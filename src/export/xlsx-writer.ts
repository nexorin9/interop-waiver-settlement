/**
 * OOXML 工作簿写入器（零依赖）：把核对表的行列写成真正能打开的 xlsx。
 *
 * 与读侧 `src/adapters/ooxml.ts` 是一对——读侧还原「行 × 列」与合并区间，
 * 写侧产出同样形状的文件。**写出的文件要能被 Excel 与 WPS 正常打开**，
 * 所以这里补齐了样式：表头加粗底色、金额列带千分位显示格式、首行冻结、
 * 表头行自动筛选。
 *
 * 财务科要看的是钱：`#,##0.00` 显示格式让 1234.5 显示成「1,234.50」，
 * 而底层存的仍是数值 1234.5（可以直接求和）。金额列写数值而不是文本，
 * 是「xlsx 版给财务做账、CSV 版贴进邮件与工单」这两条路的分工所在。
 *
 * 不写修改时间（见 `zip-writer.ts`）：同一批数据两次导出必须逐字节一致。
 */
import { zip, type ZipEntry } from './zip-writer.ts';

/** 单元格值的类型：文本、数值、空。 */
export type CellValue = string | number | null;

/** 列的呈现方式。 */
export type ColumnKind = 'text' | 'amount' | 'integer';

export interface SheetColumnSpec {
  /** 列的中文表头。 */
  header: string;
  /** 列宽（Excel 字符宽度单位）。 */
  width: number;
  /** 列的呈现方式：金额列带千分位显示格式，整数列不带分隔符。 */
  kind?: ColumnKind;
}

export interface WorkbookSheetSpec {
  /** 工作表名。 */
  name: string;
  /** 列定义（顺序即列序）。 */
  columns: readonly SheetColumnSpec[];
  /** 数据行（不含表头行）。 */
  rows: readonly (readonly CellValue[])[];
  /** 合并区间（如 `A1:M1`）；用于表头合并的场合。 */
  merges?: readonly string[];
  /** 是否冻结首行（表头）。默认 true。 */
  freezeHeader?: boolean;
  /** 是否给表头行加自动筛选。默认 true。 */
  autoFilter?: boolean;
}

/** 样式索引：0 = 常规文本，1 = 表头，2 = 金额，3 = 整数。 */
const STYLE_TEXT = 0;
const STYLE_HEADER = 1;
const STYLE_AMOUNT = 2;
const STYLE_INTEGER = 3;

/** 0 起始列号 → 列字母（A / B / … / AA）。 */
export function indexToColumn(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** XML 文本转义。 */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 样式索引 → numFmtId（自定义格式从 164 起编号，避开内置段）。 */
const NUMFMT_AMOUNT = 164;
const NUMFMT_INTEGER = 165;

/**
 * 生成一个工作簿（返回 ZIP 字节）。
 *
 * 表头行固定在第 1 行，数据行从第 2 行起；列宽按列定义写进 `<cols>`。
 */
export function buildWorkbook(sheet: WorkbookSheetSpec): Buffer {
  const columns = sheet.columns;
  const freezeHeader = sheet.freezeHeader !== false;
  const autoFilter = sheet.autoFilter !== false;

  // 共享字符串表：重复值（结论、依据条款号）只存一份，3000 行的表小一大截。
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const share = (value: string): number => {
    const existing = sharedIndex.get(value);
    if (existing !== undefined) return existing;
    sharedIndex.set(value, shared.length);
    shared.push(value);
    return shared.length - 1;
  };

  const headerCells = columns
    .map((column, index) => {
      const ref = `${indexToColumn(index)}1`;
      return `<c r="${ref}" s="${STYLE_HEADER}" t="s"><v>${share(column.header)}</v></c>`;
    })
    .join('');

  const dataRows = sheet.rows
    .map((row, rowIndex) => {
      const rowNumber = rowIndex + 2;
      const cells = row
        .map((value, colIndex) => {
          const ref = `${indexToColumn(colIndex)}${rowNumber}`;
          const kind = columns[colIndex]?.kind ?? 'text';
          if (value === null || value === undefined) {
            return `<c r="${ref}" s="${STYLE_TEXT}" t="s"><v>${share('')}</v></c>`;
          }
          if (typeof value === 'number') {
            const style = kind === 'amount' ? STYLE_AMOUNT : kind === 'integer' ? STYLE_INTEGER : STYLE_TEXT;
            return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
          }
          return `<c r="${ref}" s="${STYLE_TEXT}" t="s"><v>${share(value)}</v></c>`;
        })
        .join('');
      return `<row r="${rowNumber}">${cells}</row>`;
    })
    .join('');

  const lastColumn = indexToColumn(Math.max(columns.length - 1, 0));
  const lastRow = sheet.rows.length + 1;

  const sheetViews = freezeHeader
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '';

  const colsXml = columns.length
    ? `<cols>${columns
        .map(
          (column, index) =>
            `<col min="${index + 1}" max="${index + 1}" width="${column.width}" customWidth="1"/>`,
        )
        .join('')}</cols>`
    : '';

  const filterXml = autoFilter ? `<autoFilter ref="A1:${lastColumn}${lastRow}"/>` : '';

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    sheetViews +
    colsXml +
    `<sheetData><row r="1">${headerCells}</row>${dataRows}</sheetData>` +
    filterXml +
    (sheet.merges && sheet.merges.length > 0
      ? `<mergeCells count="${sheet.merges.length}">${sheet.merges
          .map((m) => `<mergeCell ref="${m}"/>`)
          .join('')}</mergeCells>`
      : '') +
    '</worksheet>';

  const sharedXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">` +
    shared.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('') +
    '</sst>';

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${escapeXml(sheet.name)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  // 样式表：表头（加粗 + 浅灰底）、金额（#,##0.00）、整数（0）。
  // fill 索引 0（none）与 1（gray125）是 OOXML 规范要求必须存在的两个填充。
  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="2">' +
    `<numFmt numFmtId="${NUMFMT_AMOUNT}" formatCode="#,##0.00"/>` +
    `<numFmt numFmtId="${NUMFMT_INTEGER}" formatCode="0"/>` +
    '</numFmts>' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFEFF3F5"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="1"><border/></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="4">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
    `<xf numFmtId="${NUMFMT_AMOUNT}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="${NUMFMT_INTEGER}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
    '</cellXfs>' +
    // 具名样式：Excel 与 openpyxl 都要求有一个默认的「常规」样式，
    // 少了它打开时会报「工作簿没有默认样式」。
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    { name: 'xl/sharedStrings.xml', data: sharedXml },
    { name: 'xl/styles.xml', data: stylesXml },
  ];

  return zip(entries);
}
