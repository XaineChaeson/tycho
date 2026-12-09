// Guards structured approval Q&A JSON parsing and escaped-newline normalization for `task_input.text`,
// preventing raw JSON walls (`[{"question":...,"answer":"...\\n\\n..."}]`) from leaking into the UI
// while keeping ordinary Markdown instructions and Windows paths intact.
import { describe, expect, test } from 'vitest';
import { normalizeEscapedProse, parseTaskInput } from './task-input-parser';

describe('parseTaskInput', () => {
  test('parses production answer_approval JSON array with markdown headings, lists, and code', () => {
    const raw = JSON.stringify([
      {
        question: '4B 是否按「两段切」立项（scan 自包含速推 AST + 回调平直迁 SourceExpr，约 2–3K 新行换取 ~30K 行删除）？',
        context: '战役 4B 的范围与顺序',
        answer: '立项两段切（推荐） —— 基于 `dc0562c2` 一次性完成：\n\n1. **明确拍板全部 7 个阻塞边界**\n2. 阶段一：实现自包含 `ql.scan` 速推 AST\n3. 全量回归验证通过后推送',
      },
    ]);

    const parsed = parseTaskInput(raw);
    expect(parsed.kind).toBe('approval_qa');
    if (parsed.kind !== 'approval_qa') return;
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.question).toContain('4B 是否按「两段切」立项');
    expect(parsed.items[0]!.context).toBe('战役 4B 的范围与顺序');
    expect(parsed.items[0]!.answer).toContain('\n\n1. **明确拍板全部 7 个阻塞边界**');
    expect(parsed.items[0]!.answer).not.toContain('\\n');
  });

  test('parses multi-question auto_proceeded array', () => {
    const raw = JSON.stringify([
      { question: '是否先发预览版？', about: '发布节奏', answer: '先发预览版', auto_proceeded: true },
      { question: '是否开启独立复核？', answer: '开启' },
    ]);

    const parsed = parseTaskInput(raw);
    expect(parsed.kind).toBe('approval_qa');
    if (parsed.kind !== 'approval_qa') return;
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toEqual({
      question: '是否先发预览版？',
      context: '发布节奏',
      answer: '先发预览版',
      autoProceeded: true,
    });
    expect(parsed.items[1]).toEqual({
      question: '是否开启独立复核？',
      answer: '开启',
    });
  });

  test('parses double-encoded JSON string and wrapped object payloads', () => {
    const inner = JSON.stringify([{ question: '采用方案 A 吗？', answer: '同意\\n\\n1. 立即执行' }]);
    const doubleEncoded = JSON.stringify(inner);
    const parsedDouble = parseTaskInput(doubleEncoded);
    expect(parsedDouble.kind).toBe('approval_qa');
    if (parsedDouble.kind === 'approval_qa') {
      expect(parsedDouble.items[0]!.answer).toBe('同意\n\n1. 立即执行');
    }

    const wrapped = JSON.stringify({ answers: [{ question: '切到标准档？', context: '算力策略', answer: '确认' }] });
    const parsedWrapped = parseTaskInput(wrapped);
    expect(parsedWrapped.kind).toBe('approval_qa');
    if (parsedWrapped.kind === 'approval_qa') {
      expect(parsedWrapped.items[0]!.question).toBe('切到标准档？');
      expect(parsedWrapped.items[0]!.context).toBe('算力策略');
    }
  });

  test('parses embedded or fenced Q&A JSON with surrounding notes', () => {
    const raw = '主人拍板结果：\n```json\n[{"question":"保留旧目录？","answer":"直接删除"}]\n```\n请按此继续。';
    const parsed = parseTaskInput(raw);
    expect(parsed.kind).toBe('approval_qa');
    if (parsed.kind !== 'approval_qa') return;
    expect(parsed.prefix).toBe('主人拍板结果：');
    expect(parsed.suffix).toBe('请按此继续。');
    expect(parsed.items[0]!.answer).toBe('直接删除');
  });

  test('keeps ordinary markdown instructions and non-QA JSON as markdown', () => {
    const plain = '请优先核对 `D:\\node\\config.json` 并补充回归用例。';
    const parsed = parseTaskInput(plain);
    expect(parsed.kind).toBe('markdown');
    if (parsed.kind === 'markdown') {
      expect(parsed.text).toBe(plain);
      expect(parsed.isLong).toBe(false);
    }

    const randomJson = JSON.stringify([{ id: 1, name: 'not-a-qa' }]);
    expect(parseTaskInput(randomJson).kind).toBe('markdown');
  });

  test('normalizeEscapedProse preserves inline code escapes and Windows paths', () => {
    expect(normalizeEscapedProse('第一段\\n\\n1. 第二段，保留 `foo\\nbar` 与 `D:\\new\\test`')).toBe(
      '第一段\n\n1. 第二段，保留 `foo\\nbar` 与 `D:\\new\\test`',
    );
    expect(normalizeEscapedProse('文件路径 D:\\node\\app.ts')).toBe('文件路径 D:\\node\\app.ts');
  });
});
