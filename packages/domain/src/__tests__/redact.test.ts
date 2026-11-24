import { describe, expect, it } from 'vitest';
import { prepareEvidence, scanForSecrets } from '../redact';

describe('scanForSecrets', () => {
  it('replaces a credential that appears in free text, where no key name gives it away', () => {
    const { value, redacted } = scanForSecrets({
      detail: '我调用时带了 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk 才成功',
    });
    expect(redacted).toBe(true);
    expect(String((value as { detail: string }).detail)).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(String((value as { detail: string }).detail)).toContain('[redacted]');
  });

  it('catches the shapes a platform token actually has', () => {
    const samples = [
      'lh_mcp_9f2a1c7b4e8d3a6f5c2b1a9e8d7c6b5a',
      'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----',
    ];
    for (const sample of samples) {
      expect(scanForSecrets({ any: `值：${sample}`, }).redacted, sample).toBe(true);
    }
    // 长十六进制串（32 位以上）也是密钥常见形态
    expect(scanForSecrets({ any: 'a'.repeat(40) }).redacted).toBe(true);
  });

  it('leaves ordinary prose alone, including the word token', () => {
    const text = '这个 token 的 scope 里没有 translation.review，所以调用失败了';
    const { value, redacted } = scanForSecrets({ detail: text });
    expect(redacted).toBe(false);
    expect((value as { detail: string }).detail).toBe(text);
  });

  it('walks nested structures, not just the top level', () => {
    const { redacted } = scanForSecrets({ response: { error: { message: 'bad key sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' } } });
    expect(redacted).toBe(true);
  });
});

describe('prepareEvidence', () => {
  it('truncates over-sized evidence with a marker instead of dropping the report', () => {
    const big = { html: 'x'.repeat(20_000) };
    const prepared = prepareEvidence(big);
    expect(prepared.truncated).toBe(true);
    expect(prepared.value).toMatchObject({ truncated: true });
    expect(JSON.stringify(prepared.value).length).toBeLessThanOrEqual(4096 + 200);
  });

  it('keeps what fits, unchanged', () => {
    const small = { error: { code: 'FRAME_OVERFLOW', message: '坐标出框' } };
    const prepared = prepareEvidence(small);
    expect(prepared).toMatchObject({ value: small, redacted: false, truncated: false });
  });

  it('redacts before truncating, so a secret near the cut is not half-kept', () => {
    // Over budget with the token in the part that survives: truncate first and the marker carries
    // the raw token, or a cut-off piece of it that no longer looks like a credential to the scanner.
    const prepared = prepareEvidence({ detail: `lh_mcp_9f2a1c7b4e8d3a6f5c2b1a9e8d7c6b5a ${'x'.repeat(5000)}` });
    expect(prepared.truncated).toBe(true);
    const marker = JSON.stringify(prepared.value);
    expect(marker).not.toContain('lh_mcp_9f2a');
    expect(marker).toContain('[redacted]');
  });

  it('keeps the marker inside the budget even though a preview is escaped a second time', () => {
    // The preview is JSON text, so serializing the marker escapes it again: quotes and backslashes
    // double. The budget has to cover what actually gets written, not the slice that was taken.
    const payloads = ['"'.repeat(6000), '\\'.repeat(6000), `汉${'\\"'.repeat(3000)}`];
    for (const payload of payloads) {
      const prepared = prepareEvidence({ payload });
      expect(prepared.truncated, payload.slice(0, 4)).toBe(true);
      expect(
        Buffer.byteLength(JSON.stringify(prepared.value), 'utf8'),
        payload.slice(0, 4),
      ).toBeLessThanOrEqual(4096);
      // Still a preview to read, not an empty marker.
      expect((prepared.value as { preview: string }).preview.length).toBeGreaterThan(0);
    }

    // And the bound follows the caller's budget, not the default.
    const custom = prepareEvidence({ payload: '"'.repeat(6000) }, 1024);
    expect(Buffer.byteLength(JSON.stringify(custom.value), 'utf8')).toBeLessThanOrEqual(1024);
  });
});
