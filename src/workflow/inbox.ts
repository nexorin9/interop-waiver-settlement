/**
 * 投递目录监听：批次发现 + 文件落地完成信号。
 *
 * 结算日的现实是：区域平台把互认减免明细「投」进 `inbox/waiver/`，但文件
 * 是一段一段落盘的。文件还没落完就去读，会读到半张表、半个金额——于是
 * 这一批的结论整体作废，医保办还得回头找平台重发。所以触发不看「文件出现
 * 了没有」，看**文件大小稳住了没有**：连续两次扫描，大小与修改时间都没变，
 * 才算落地完成，才触发一次运行。
 *
 * 源产品对应实现：`<工作流 crate>/src/lib.rs:320` 的 `on_event`——
 * 「外部事件落到目标处即触发一次运行，**触发匹配与执行分离**」。源侧的
 * 「事件」是频道消息，本侧的「事件」是投递目录里落稳的批次文件；两侧同
 * 一条纪律：触发只负责把事件**认出来**，不负责把业务跑完；同一批重复触
 * 发由幂等层拦截，而不是靠触发器自己记着「我见过它」。
 */
import { readdirSync, statSync, type Dirent } from 'node:fs';
import { basename, extname, join } from 'node:path';

/** 投递目录里发现的一个候选批次文件。 */
export interface InboxCandidate {
  /** 批次号：投递子目录名（平铺投递时取文件名去扩展名）。 */
  batch_no: string;
  /** 文件绝对路径。 */
  file_path: string;
  /** 文件名（含扩展名）。 */
  file_name: string;
  /** 文件字节数。 */
  size_bytes: number;
  /**
   * 文件修改时间（毫秒时间戳）。
   *
   * 引擎靠它判断「这份文件是不是已经跑过」：**文件变了才重跑**，没变就不
   * 重跑（见 `src/workflow/engine.ts` 的 `pollInbox`）。手工构造的候选
   * （运维的 `rerun` 命令）不给这个值——那一刻是**人**点名要重跑。
   */
  mtime_ms?: number;
  /** 连续两次扫描大小与修改时间未变 → 落地完成，可以触发。 */
  stable: boolean;
  /** 同一批次目录里还有几个同类文件（只取第一个作为批次载荷）。 */
  sibling_files: number;
}

/**
 * 文件名匹配规则 → 正则。只支持 `*` 与 `?`，其余字符按字面量处理。
 *
 * 刻意不做递归通配（`**`）：投递目录的现场约定是
 * `inbox/waiver/<批次号>/<明细文件>`，多一层就说明流程走偏了，
 * 宁可少认也不要认错批次。
 */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

interface Observation {
  size: number;
  mtime_ms: number;
}

/**
 * 投递目录扫描器。
 *
 * 扫描器**记住**上一次看到每个文件时的大小与修改时间，因此「稳住了没有」
 * 是跨扫描比较出来的，不是一次扫描能得出的结论。进程重启后记忆归零，
 * 第一轮扫描全部视为「还在落地」——宁可晚一轮触发，也不要读到半张表。
 */
export class InboxScanner {
  private readonly observations = new Map<string, Observation>();
  private readonly inboxDir: string;
  private readonly pattern: string;

  constructor(inboxDir: string, pattern: string) {
    this.inboxDir = inboxDir;
    this.pattern = pattern;
  }

  /** 扫一遍投递目录，返回本次见到的候选批次（含尚未落稳的）。 */
  scan(): InboxCandidate[] {
    const matcher = globToRegExp(this.pattern);
    const candidates: InboxCandidate[] = [];

    let entries: Dirent[];
    try {
      entries = readdirSync(this.inboxDir, { withFileTypes: true });
    } catch {
      // 投递目录还不存在：常驻进程刚起来时是常态，不算错误。
      return [];
    }

    for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (entry.isDirectory()) {
        // `inbox/waiver/<批次号>/<明细文件>` —— 目录名即批次号。
        const dir = join(this.inboxDir, entry.name);
        let files: string[];
        try {
          files = readdirSync(dir).sort();
        } catch {
          continue;
        }
        const matched = files.filter((name) => matcher.test(name));
        if (matched.length === 0) continue;
        candidates.push(this.observe(entry.name, join(dir, matched[0]), matched[0], matched.length - 1));
      } else if (entry.isFile() && matcher.test(entry.name)) {
        // 平铺投递：`inbox/waiver/<批次号>.xlsx`，批次号取文件名去扩展名。
        const batchNo = basename(entry.name, extname(entry.name));
        candidates.push(this.observe(batchNo, join(this.inboxDir, entry.name), entry.name, 0));
      }
    }
    return candidates;
  }

  /** 记录本次观测，并与上一次比较得出「是否已落稳」。 */
  private observe(
    batchNo: string,
    filePath: string,
    fileName: string,
    siblings: number,
  ): InboxCandidate {
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = statSync(filePath);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      // 扫描与 stat 之间文件被挪走：按 0 字节处理，下次扫描自然重新认。
    }
    const previous = this.observations.get(filePath);
    const stable =
      previous !== undefined && previous.size === size && previous.mtime_ms === mtimeMs;
    this.observations.set(filePath, { size, mtime_ms: mtimeMs });
    return {
      batch_no: batchNo,
      file_path: filePath,
      file_name: fileName,
      size_bytes: size,
      mtime_ms: mtimeMs,
      stable,
      sibling_files: siblings,
    };
  }
}
