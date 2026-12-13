import fs from 'node:fs';
import { getAssetPath } from '../shared/paths.js';
import { estimateTokens } from '../shared/tokens.js';

export const REQUIRED_CHECKPOINT_SECTIONS = [
  'Goal',
  'Constraints & Preferences',
  'Completed Work',
  'Current State',
  'Blockers',
  'Key Decisions',
  'Pending User Asks',
  'Critical Context & Relevant Files',
] as const;

export interface SecretWarning {
  kind: string;
  line: number;
  preview: string;
}

export interface CheckpointValidationResult {
  valid: boolean;
  missing_sections: string[];
  empty_sections: string[];
  secret_warnings: SecretWarning[];
  stats: {
    chars: number;
    estimated_tokens: number;
  };
}

const PLACEHOLDER_REGEX = /^(<redacted>|redacted|\*{3,}|x{4,}|your[_-].+|example[_-].+|dummy[_-].+|placeholder)$/i;

const SECRET_PATTERNS: Array<{ kind: string; regex: RegExp; captureGroup?: number }> = [
  { kind: 'private_key', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
  { kind: 'openai_or_anthropic_key', regex: /\bsk-(?:proj-|ant-api\d+-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { kind: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'bearer_token', regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})\b/gi, captureGroup: 1 },
  {
    kind: 'secret_assignment',
    regex: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|private[_-]?key)\b\s*[:=]\s*['"]?([A-Za-z0-9_\-./+=]{12,})['"]?/gi,
    captureGroup: 1,
  },
];

function redactPreview(secret: string): string {
  if (secret.length <= 8) return '<REDACTED>';
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export function getCheckpointTemplate(): string {
  const templatePath = getAssetPath('prompts', 'compact-checkpoint.md');
  return fs.readFileSync(templatePath, 'utf8');
}

export function scanForSecrets(content: string): SecretWarning[] {
  const warnings: SecretWarning[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of SECRET_PATTERNS) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(line)) !== null) {
        const value = (rule.captureGroup ? match[rule.captureGroup] : match[0]) ?? match[0];
        if (PLACEHOLDER_REGEX.test(value.trim())) continue;
        warnings.push({
          kind: rule.kind,
          line: i + 1,
          preview: redactPreview(value),
        });
      }
    }
  }

  return warnings;
}

export function validateCheckpoint(content: string): CheckpointValidationResult {
  const text = content ?? '';
  const lines = text.split(/\r?\n/);
  const sectionBodies = new Map<string, string[]>();

  let currentSection: string | null = null;
  let inCodeFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
    }

    if (!inCodeFence) {
      const headingMatch = trimmed.match(/^##\s+(.+?)\s*$/);
      if (headingMatch) {
        currentSection = headingMatch[1];
        if (!sectionBodies.has(currentSection)) {
          sectionBodies.set(currentSection, []);
        }
        continue;
      }
    }

    if (currentSection !== null) {
      sectionBodies.get(currentSection)!.push(line);
    }
  }

  const missing_sections: string[] = [];
  const empty_sections: string[] = [];

  for (const required of REQUIRED_CHECKPOINT_SECTIONS) {
    if (!sectionBodies.has(required)) {
      missing_sections.push(`## ${required}`);
      continue;
    }
    const bodyText = sectionBodies
      .get(required)!
      .join('\n')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^[-*]\s*$/gm, '')
      .trim();
    if (!bodyText) {
      empty_sections.push(`## ${required}`);
    }
  }

  const secret_warnings = scanForSecrets(text);

  return {
    valid: missing_sections.length === 0 && empty_sections.length === 0 && secret_warnings.length === 0,
    missing_sections,
    empty_sections,
    secret_warnings,
    stats: {
      chars: text.length,
      estimated_tokens: estimateTokens(text),
    },
  };
}
