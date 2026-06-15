'use strict';

const { spawn } = require('child_process');
const path = require('path');

const CLAUDE_BIN = 'claude';
const CLAUDE_MODEL = 'claude-sonnet-4-6';
const DEFAULT_TIMEOUT = 120000;

// Charge le token OAuth depuis le fichier credentials si absent de l'env
function buildEnv() {
  const env = Object.assign({}, process.env);
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
    try {
      const credsPath = path.join(process.env.HOME || require('os').homedir(), '.claude', '.credentials.json');
      const creds = JSON.parse(require('fs').readFileSync(credsPath, 'utf8'));
      const token = creds?.claudeAiOauth?.accessToken || creds?.oauthToken || creds?.accessToken;
      if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    } catch (_) {}
  }
  return env;
}

// Appel Claude CLI en mode -p (print). Combine system + user en un seul prompt.
// Retourne le texte stdout brut.
function callClaude(systemPrompt, userPrompt, opts = {}) {
  return new Promise((resolve, reject) => {
    const timeout = opts.timeout || DEFAULT_TIMEOUT;
    const model = opts.model || CLAUDE_MODEL;

    const combined = systemPrompt
      ? `<system>\n${systemPrompt}\n</system>\n\n${userPrompt}`
      : userPrompt;

    const args = [
      '-p',
      '--model', model,
    ];

    const child = spawn(CLAUDE_BIN, args, {
      env: buildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      reject(new Error(`Claude CLI timeout after ${timeout}ms`));
    }, timeout);

    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });

    child.stdin.write(combined);
    child.stdin.end();

    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code !== 0) {
        return reject(new Error(`Claude CLI exit ${code}: ${stderr.slice(0, 300)}`));
      }
      resolve(stdout.trim());
    });

    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// Extrait le premier bloc JSON valide depuis un texte brut
function extractJson(text) {
  // Essaie code fence d'abord
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) {
    try { return JSON.parse(fenceMatch[1].trim()); } catch (_) {}
  }
  // Extrait premier { ... }
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (braceMatch) {
    try { return JSON.parse(braceMatch[0]); } catch (_) {}
  }
  throw new Error(`Aucun JSON valide dans la reponse: ${text.slice(0, 200)}`);
}

module.exports = { callClaude, extractJson };
