export function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function detectEol(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function isHeaderLine(line: string): boolean {
  return /^\s*\[/.test(line);
}

function normalizePathCompare(p: string): string {
  const fwd = p.replace(/\\/g, '/').trim();
  return process.platform === 'win32' ? fwd.toLowerCase() : fwd;
}

function findTopLevelEndIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (isHeaderLine(lines[i])) return i;
  }
  return lines.length;
}

function parseTomlStringLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    const match = trimmed.match(/^"((?:\\.|[^"\\])*)"/);
    if (match) {
      return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (trimmed.startsWith("'")) {
    const match = trimmed.match(/^'([^']*)'/);
    if (match) return match[1];
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function collapseTrailingBlankLines(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1].trim() === '') {
    out.pop();
  }
  return out;
}

export function getTopLevelKeyValue(toml: string, key: string): string | null {
  const lines = toml.split(/\r?\n/);
  const topEnd = findTopLevelEndIndex(lines);
  const keyRegex = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`);
  for (let i = 0; i < topEnd; i++) {
    const m = lines[i].match(keyRegex);
    if (m) return parseTomlStringLiteral(m[1]);
  }
  return null;
}

export function upsertTopLevelKey(
  toml: string,
  key: string,
  quotedValue: string,
  overwrite: boolean,
): { content: string; action: 'added' | 'updated' | 'preserved'; previousRawLine?: string } {
  const eol = detectEol(toml);
  const lines = toml.length === 0 ? [] : toml.split(/\r?\n/);
  const topEnd = findTopLevelEndIndex(lines);
  const keyRegex = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`);

  for (let i = 0; i < topEnd; i++) {
    if (keyRegex.test(lines[i])) {
      const previousRawLine = lines[i];
      if (!overwrite) {
        return { content: toml, action: 'preserved', previousRawLine };
      }
      lines[i] = `${key} = ${quotedValue}`;
      return { content: lines.join(eol), action: 'updated', previousRawLine };
    }
  }

  const newLine = `${key} = ${quotedValue}`;
  if (lines.length === 0) {
    return { content: `${newLine}${eol}`, action: 'added' };
  }

  // Insert at the end of top-level keys (right before trailing blanks preceding first table)
  let insertAt = topEnd;
  while (insertAt > 0 && lines[insertAt - 1].trim() === '') {
    insertAt--;
  }
  lines.splice(insertAt, 0, newLine);
  if (insertAt + 1 < lines.length && isHeaderLine(lines[insertAt + 1])) {
    lines.splice(insertAt + 1, 0, '');
  }
  return { content: lines.join(eol), action: 'added' };
}

export function removeOrRestoreTopLevelKey(
  toml: string,
  key: string,
  previousRawLine?: string,
): string {
  const eol = detectEol(toml);
  const lines = toml.split(/\r?\n/);
  const topEnd = findTopLevelEndIndex(lines);
  const keyRegex = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`);

  for (let i = 0; i < topEnd; i++) {
    if (keyRegex.test(lines[i])) {
      if (previousRawLine !== undefined) {
        lines[i] = previousRawLine;
      } else {
        lines.splice(i, 1);
        // Clean duplicate blank line left behind at top of file
        while (i < lines.length && i === 0 && lines[0].trim() === '') {
          lines.splice(0, 1);
        }
      }
      break;
    }
  }

  const cleaned = collapseTrailingBlankLines(lines);
  return cleaned.length > 0 ? `${cleaned.join(eol)}${eol}` : '';
}

function findNamedTableRange(lines: string[], tableHeader: string): [number, number] | null {
  const escaped = tableHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRegex = new RegExp(`^\\s*${escaped}\\s*(?:#.*)?$`);

  for (let i = 0; i < lines.length; i++) {
    if (headerRegex.test(lines[i])) {
      let end = i + 1;
      while (end < lines.length && !isHeaderLine(lines[end])) {
        end++;
      }
      return [i, end];
    }
  }
  return null;
}

export function hasNamedTable(toml: string, tableHeader: string): boolean {
  return findNamedTableRange(toml.split(/\r?\n/), tableHeader) !== null;
}

export function upsertNamedTable(
  toml: string,
  tableHeader: string,
  bodyLines: string[],
): { content: string; existed: boolean } {
  const eol = detectEol(toml);
  const lines = toml.length === 0 ? [] : toml.split(/\r?\n/);
  const range = findNamedTableRange(lines, tableHeader);
  const block = [tableHeader, ...bodyLines];

  if (range) {
    const [start, end] = range;
    const hasFollowingSection = end < lines.length;
    const replacement = hasFollowingSection ? [...block, ''] : block;
    lines.splice(start, end - start, ...replacement);
    const cleaned = collapseTrailingBlankLines(lines);
    return { content: `${cleaned.join(eol)}${eol}`, existed: true };
  }

  const cleaned = collapseTrailingBlankLines(lines);
  if (cleaned.length > 0) cleaned.push('');
  cleaned.push(...block);
  return { content: `${cleaned.join(eol)}${eol}`, existed: false };
}

export function removeNamedTable(toml: string, tableHeader: string): string {
  const eol = detectEol(toml);
  const lines = toml.split(/\r?\n/);
  const range = findNamedTableRange(lines, tableHeader);
  if (!range) return toml;

  let [start, end] = range;
  if (start > 0 && lines[start - 1].trim() === '' && (end >= lines.length || isHeaderLine(lines[end]))) {
    start--;
  }
  lines.splice(start, end - start);
  const cleaned = collapseTrailingBlankLines(lines);
  return cleaned.length > 0 ? `${cleaned.join(eol)}${eol}` : '';
}

function findSkillConfigRange(
  lines: string[],
  normalizedTargetPath: string,
): { start: number; end: number; enabledLineIndex: number; enabledValue: boolean | null } | null {
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\[\[skills\.config\]\]\s*(?:#.*)?$/.test(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !isHeaderLine(lines[end])) {
      end++;
    }
    let matchedPath = false;
    let enabledLineIndex = -1;
    let enabledValue: boolean | null = null;
    for (let j = i + 1; j < end; j++) {
      const pathMatch = lines[j].match(/^\s*path\s*=\s*(.+)$/);
      if (pathMatch) {
        const parsed = parseTomlStringLiteral(pathMatch[1]);
        if (normalizePathCompare(parsed) === normalizePathCompare(normalizedTargetPath)) {
          matchedPath = true;
        }
      }
      const enabledMatch = lines[j].match(/^\s*enabled\s*=\s*(true|false)\b/i);
      if (enabledMatch) {
        enabledLineIndex = j;
        enabledValue = enabledMatch[1].toLowerCase() === 'true';
      }
    }
    if (matchedPath) {
      return { start: i, end, enabledLineIndex, enabledValue };
    }
  }
  return null;
}

export function findSkillConfigEnabled(toml: string, skillPath: string): boolean | null {
  const found = findSkillConfigRange(toml.split(/\r?\n/), skillPath);
  return found ? found.enabledValue : null;
}

export function upsertSkillConfig(
  toml: string,
  skillPath: string,
): { content: string; existed: boolean; previousEnabled: boolean | null } {
  const eol = detectEol(toml);
  const lines = toml.length === 0 ? [] : toml.split(/\r?\n/);
  const found = findSkillConfigRange(lines, skillPath);

  if (found) {
    if (found.enabledLineIndex >= 0) {
      lines[found.enabledLineIndex] = 'enabled = true';
    } else {
      lines.splice(found.start + 1, 0, 'enabled = true');
    }
    const cleaned = collapseTrailingBlankLines(lines);
    return {
      content: `${cleaned.join(eol)}${eol}`,
      existed: true,
      previousEnabled: found.enabledValue,
    };
  }

  const cleaned = collapseTrailingBlankLines(lines);
  if (cleaned.length > 0) cleaned.push('');
  cleaned.push('[[skills.config]]');
  cleaned.push('enabled = true');
  cleaned.push(`path = "${escapeTomlString(skillPath)}"`);
  return {
    content: `${cleaned.join(eol)}${eol}`,
    existed: false,
    previousEnabled: null,
  };
}

export function removeOrRestoreSkillConfig(
  toml: string,
  skillPath: string,
  existedBefore: boolean,
  previousEnabled: boolean | null,
): string {
  const eol = detectEol(toml);
  const lines = toml.split(/\r?\n/);
  const found = findSkillConfigRange(lines, skillPath);
  if (!found) return toml;

  if (existedBefore && previousEnabled !== null) {
    if (found.enabledLineIndex >= 0) {
      lines[found.enabledLineIndex] = `enabled = ${previousEnabled}`;
    }
  } else {
    let start = found.start;
    if (start > 0 && lines[start - 1].trim() === '' && (found.end >= lines.length || isHeaderLine(lines[found.end]))) {
      start--;
    }
    lines.splice(start, found.end - start);
  }

  const cleaned = collapseTrailingBlankLines(lines);
  return cleaned.length > 0 ? `${cleaned.join(eol)}${eol}` : '';
}
