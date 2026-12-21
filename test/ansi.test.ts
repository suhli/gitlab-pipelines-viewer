import { describe, expect, it } from 'vitest';
import { parseAnsiText, stripAnsi } from '../src/shared/ansi';

describe('ANSI log parser', () => {
  it('parses standard, bright, 256-color, and 24-bit RGB SGR codes', () => {
    const input =
      '\x1b[1;32mOK\x1b[0m \x1b[38;5;196m256red\x1b[0m \x1b[38;2;10;20;30mrgb\x1b[0m';
    const { lines } = parseAnsiText(input);
    expect(lines).toHaveLength(1);
    const segs = lines[0].segments;
    expect(segs[0]).toMatchObject({ text: 'OK', style: { bold: true, fg: '#0dbc79' } });
    expect(segs[2]).toMatchObject({ text: '256red', style: { fg: '#ff0000' } });
    expect(segs[4]).toMatchObject({ text: 'rgb', style: { fg: '#0a141e' } });
  });

  it('handles carriage returns and strips GitLab section markers', () => {
    const input = 'section_start:1700000000:step_script\r\x1b[0KProgress 10%\rProgress 100%\n';
    expect(stripAnsi(input)).toBe('Progress 100%\n');
  });

  it('keeps untrusted HTML payloads strictly as literal text segments (no HTML rendering)', () => {
    const xss = '\x1b[31m<script>alert("xss")</script><img src=x onerror=alert(1)>\x1b[0m';
    const { lines } = parseAnsiText(xss);
    expect(lines[0].segments).toHaveLength(1);
    expect(lines[0].segments[0].text).toBe('<script>alert("xss")</script><img src=x onerror=alert(1)>');
    expect(lines[0].segments[0].style.fg).toBe('#cd3131');
  });
});
