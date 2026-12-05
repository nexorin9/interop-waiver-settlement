#!/usr/bin/env python3
"""把 UTF-8 文本按 GB18030 编码后写到 stdout。

仅供开发期造样例文件用（Node 的 TextEncoder 只出 UTF-8，编不出 GB18030）。
运行时不需要这个脚本。
"""
import sys

data = sys.stdin.buffer.read()
sys.stdout.buffer.write(data.decode("utf-8").encode("gb18030"))
