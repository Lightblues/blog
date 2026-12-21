#!/usr/bin/env node
/**
 * Convert a Hexo Markdown post into a Substack draft (and optionally publish
 * web-only + backdate) via Agent Chrome + playwright-cli.
 *
 * Usage:
 *   node tools/publish-substack.mjs source/_posts/newsletter/26w51.md --dry-run
 *   node tools/publish-substack.mjs source/_posts/newsletter/26w51.md
 *   node tools/publish-substack.mjs source/_posts/newsletter/26w51.md --publish --backdate
 *
 * Flags:
 *   --dry-run        Parse & validate Markdown -> ProseMirror JSON without touching Substack
 *   --out <file>     Write generated JSON payload to <file>
 *   --publish        Publish after creating draft (web-only unless --send-email is passed)
 *   --send-email     Allow sending Substack email blast (only valid with --publish)
 *   --backdate       After publishing, PUT post_date from frontmatter `date`
 *   --no-cover-body  Set cover_image metadata only; skip inserting cover at top of body
 *   --ref-post <id>  Post/draft ID used to read draft_bylines (default: 230275123)
 *   --substack <url> Substack origin (default: https://easonsi.substack.com)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_AC = '/root/.cursor/skills/agent-chrome/scripts/agent-chrome';
const DEFAULT_SUBSTACK = 'https://easonsi.substack.com';
const DEFAULT_REF_POST = '230275123';

function parseArgs(argv) {
  const args = {
    file: null,
    dryRun: false,
    out: null,
    publish: false,
    sendEmail: false,
    backdate: false,
    noCoverBody: false,
    refPost: DEFAULT_REF_POST,
    substack: DEFAULT_SUBSTACK,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--publish') args.publish = true;
    else if (a === '--send-email') args.sendEmail = true;
    else if (a === '--backdate') args.backdate = true;
    else if (a === '--no-cover-body') args.noCoverBody = true;
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--ref-post') args.refPost = argv[++i];
    else if (a === '--substack') args.substack = argv[++i];
    else if (!a.startsWith('-') && !args.file) args.file = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!args.file) {
    throw new Error('Missing Markdown file path. Run with --dry-run to inspect output.');
  }
  if (args.sendEmail && !args.publish) {
    throw new Error('--send-email requires --publish');
  }
  return args;
}

function unquote(v) {
  const s = v.trim();
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s;
}

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error('Missing YAML frontmatter delimited by ---');
  const fmLines = m[1].split(/\r?\n/);
  const fm = {};
  const seen = new Set();
  for (const line of fmLines) {
    if (!line.trim() || /^\s/.test(line) || line.trim().startsWith('#')) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    if (seen.has(key)) {
      throw new Error(`Duplicate frontmatter key "${key}" detected — please remove the duplicate first.`);
    }
    seen.add(key);
    const val = unquote(kv[2]);
    fm[key] = val === '' || val === 'null' ? null : val;
  }
  return { fm, body: m[2].trim() };
}

function parseHexoDate(dateStr) {
  if (!dateStr) return null;
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(dateStr)) {
    const d = new Date(dateStr);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  // Treat naive Hexo timestamps as UTC+8 (Asia/Shanghai)
  const normalized = dateStr.trim().replace(' ', 'T');
  const d = new Date(`${normalized}+08:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseInline(text) {
  const tokens = [];
  const re = /(\[[^\]]+\]\([^)]+\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
  let pos = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.start > pos) {
      tokens.push({ type: 'text', text: text.slice(pos, m.start) });
    }
    const tok = m[0];
    if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      tokens.push({
        type: 'text',
        marks: [
          {
            type: 'link',
            attrs: {
              href: lm[2],
              target: '_blank',
              rel: 'noopener noreferrer nofollow',
              class: null,
            },
          },
        ],
        text: lm[1],
      });
    } else if (tok.startsWith('**')) {
      tokens.push({ type: 'text', marks: [{ type: 'strong' }], text: tok.slice(2, -2) });
    } else if (tok.startsWith('*')) {
      tokens.push({ type: 'text', marks: [{ type: 'em' }], text: tok.slice(1, -1) });
    } else if (tok.startsWith('`')) {
      tokens.push({ type: 'text', marks: [{ type: 'code' }], text: tok.slice(1, -1) });
    }
    pos = m.index + tok.length;
  }
  if (pos < text.length) {
    tokens.push({ type: 'text', text: text.slice(pos) });
  }
  return tokens;
}

function makeCaptionedImage(src, captionText, topImage = false) {
  const content = [
    {
      type: 'image2',
      attrs: {
        src,
        srcNoWatermark: null,
        fullscreen: null,
        imageSize: null,
        height: null,
        width: null,
        resizeWidth: null,
        bytes: null,
        alt: captionText ? captionText.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') : null,
        title: null,
        type: null,
        href: null,
        belowTheFold: !topImage,
        topImage,
        internalRedirect: null,
        isProcessing: false,
        align: null,
        offset: false,
      },
    },
  ];
  if (captionText) {
    content.push({ type: 'caption', content: parseInline(captionText) });
  }
  return { type: 'captionedImage', content };
}

function bodyToProseMirror(body, { cover, coverCaption, noCoverBody }) {
  const lines = body.split(/\r?\n/);
  const content = [];
  let listStack = []; // [{ indent, type: 'ordered_list' | 'bullet_list', node }]

  const flushLists = (toIndent = -1) => {
    while (listStack.length > 0 && listStack[listStack.length - 1].indent > toIndent) {
      listStack.pop();
    }
  };

  const pushListItem = (indent, listType, itemText) => {
    while (listStack.length > 0 && listStack[listStack.length - 1].indent > indent) {
      listStack.pop();
    }
    const top = listStack[listStack.length - 1];
    const listItem = {
      type: 'list_item',
      content: [
        {
          type: 'paragraph',
          attrs: { textAlign: null },
          content: parseInline(itemText),
        },
      ],
    };
    if (top && top.indent === indent && top.type === listType) {
      top.node.content.push(listItem);
      return;
    }
    const newList =
      listType === 'ordered_list'
        ? { type: 'ordered_list', attrs: { start: 1, type: null, order: 1 }, content: [listItem] }
        : { type: 'bullet_list', content: [listItem] };
    if (top && top.indent < indent) {
      const parentItem = top.node.content[top.node.content.length - 1];
      parentItem.content.push(newList);
    } else {
      flushLists(-1);
      content.push(newList);
    }
    listStack.push({ indent, type: listType, node: newList });
  };

  // Detect if body already starts with an image matching `cover`
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
  const bodyStartsWithCover =
    Boolean(cover) &&
    /^!\[[^\]]*\]\(([^)]+)\)\s*$/.test(firstNonEmpty.trim()) &&
    firstNonEmpty.includes(cover);

  if (cover && !noCoverBody && !bodyStartsWithCover) {
    content.push(makeCaptionedImage(cover, coverCaption || null, true));
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushLists(-1);
      continue;
    }

    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      flushLists(-1);
      const isTop = content.length === 0;
      content.push(makeCaptionedImage(imgMatch[2].trim(), imgMatch[1].trim() || null, isTop));
      continue;
    }

    const hMatch = trimmed.match(/^(#{2,3})\s+(.*)$/);
    if (hMatch) {
      flushLists(-1);
      content.push({
        type: 'heading',
        attrs: { textAlign: null, level: hMatch[1].length },
        content: parseInline(hMatch[2].trim()),
      });
      continue;
    }

    if (trimmed.startsWith('> ')) {
      flushLists(-1);
      content.push({
        type: 'blockquote',
        content: [
          {
            type: 'paragraph',
            attrs: { textAlign: null },
            content: parseInline(trimmed.slice(2).trim()),
          },
        ],
      });
      continue;
    }

    const olMatch = rawLine.match(/^(\s*)\d+\.\s+(.*)$/);
    if (olMatch) {
      pushListItem(olMatch[1].length, 'ordered_list', olMatch[2].trim());
      continue;
    }

    const ulMatch = rawLine.match(/^(\s*)[-*]\s+(.*)$/);
    if (ulMatch) {
      pushListItem(ulMatch[1].length, 'bullet_list', ulMatch[2].trim());
      continue;
    }

    flushLists(-1);
    content.push({
      type: 'paragraph',
      attrs: { textAlign: null },
      content: parseInline(trimmed),
    });
  }

  return { type: 'doc', content };
}

function runCmd(bin, args, opts = {}) {
  return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function parsePlaywrightResult(stdout) {
  const m = stdout.match(/### Result\s*\n([\s\S]*?)(?:\n### |\s*$)/);
  if (!m) throw new Error(`Unexpected playwright-cli output:\n${stdout}`);
  return JSON.parse(m[1].trim());
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const absFile = path.resolve(args.file);
  const raw = fs.readFileSync(absFile, 'utf8');
  const { fm, body } = parseFrontmatter(raw);

  if (!fm.title) throw new Error('Frontmatter `title` is required.');

  const doc = bodyToProseMirror(body, {
    cover: fm.cover || null,
    coverCaption: fm.cover_caption || null,
    noCoverBody: args.noCoverBody,
  });

  const payload = {
    draft_title: fm.title,
    draft_subtitle: fm.description || fm.subtitle || '',
    cover_image: fm.cover || null,
    draft_body: JSON.stringify(doc),
    draft_bylines: [],
    audience: 'everyone',
    section_chosen: false,
    write_comment_permissions: 'everyone',
  };

  const postDateIso = parseHexoDate(fm.date);
  const summary = {
    file: path.relative(process.cwd(), absFile),
    title: payload.draft_title,
    subtitle: payload.draft_subtitle,
    cover: payload.cover_image,
    date: fm.date || null,
    postDateIso,
    topLevelNodes: doc.content.map((n) => n.type),
    publish: args.publish,
    webOnly: !args.sendEmail,
    backdate: args.backdate,
  };

  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify(payload, null, 2), 'utf8');
    summary.out = args.out;
  }

  if (args.dryRun) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const ac = process.env.AGENT_CHROME || DEFAULT_AC;
  const owner = `blog-substack-${process.pid}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'substack-pub-'));
  let createdTabs = 0;

  runCmd(ac, ['up', owner]);
  try {
    runCmd('playwright-cli', ['-s=ac', 'attach', '--cdp=http://127.0.0.1:19222'], { cwd: tmpDir });
    runCmd('playwright-cli', ['-s=ac', 'tab-new', `${args.substack}/publish/posts`], { cwd: tmpDir });
    createdTabs++;
    runCmd('playwright-cli', ['-s=ac', 'run-code', 'async page => { await page.waitForTimeout(3000); return {}; }'], {
      cwd: tmpDir,
    });

    const createCode = `async page => await page.evaluate(async ({ payload, refPost }) => {
      if (refPost) {
        const ref = await fetch('/api/v1/drafts/' + refPost, { credentials: 'include' });
        if (ref.ok) {
          const refData = await ref.json();
          payload.draft_bylines = refData.draft_bylines || (refData.publishedBylines || []).map(b => ({ id: b.id, is_guest: false }));
        }
      }
      const r = await fetch('/api/v1/drafts', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok) return { ok: false, status: r.status, error: d };
      return { ok: true, id: d.id, draft_title: d.draft_title, draft_subtitle: d.draft_subtitle, cover_image: d.cover_image };
    }, ${JSON.stringify({ payload, refPost: args.refPost })})`;

    const created = parsePlaywrightResult(
      runCmd('playwright-cli', ['-s=ac', 'run-code', createCode], { cwd: tmpDir })
    );
    if (!created.ok) {
      throw new Error(`Failed to create Substack draft: ${JSON.stringify(created)}`);
    }

    const result = { ...summary, draftId: created.id, draftUrl: `${args.substack}/publish/post/${created.id}` };

    if (args.publish) {
      runCmd('playwright-cli', ['-s=ac', 'tab-new', result.draftUrl], { cwd: tmpDir });
      createdTabs++;
      const pubCode = `async page => {
        await page.waitForTimeout(4000);
        await page.getByRole('button', { name: 'Continue' }).click();
        await page.waitForTimeout(2000);
        if (${JSON.stringify(!args.sendEmail)}) {
          await page.evaluate(() => {
            const lbl = Array.from(document.querySelectorAll('label')).find(l => l.innerText.includes('Send via email'));
            const cb = lbl?.querySelector('input[type=checkbox]') || document.querySelector('input[type=checkbox]');
            if (lbl && (!cb || cb.checked)) lbl.click();
          });
          await page.waitForTimeout(600);
          await page.getByRole('button', { name: 'Publish now', exact: true }).click();
          await page.waitForTimeout(2000);
          const confirmBtn = page.getByRole('button', { name: 'Publish on web only', exact: true });
          if (await confirmBtn.count() > 0) await confirmBtn.click();
        } else {
          await page.getByRole('button', { name: /Send to everyone now/i }).click();
        }
        await page.waitForTimeout(6000);
        return await page.evaluate(async ({ id, backdate, postDateIso }) => {
          const gr = await fetch('/api/v1/drafts/' + id, { credentials: 'include' });
          const d = await gr.json();
          let backdateStatus = null;
          let finalDate = d.post_date;
          if (d.is_published && backdate && postDateIso) {
            const pr = await fetch('/api/v1/drafts/' + id, {
              method: 'PUT',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ post_date: postDateIso }),
            });
            backdateStatus = pr.status;
            const pd = await pr.json();
            finalDate = pd.post_date || finalDate;
          }
          return { is_published: d.is_published, slug: d.slug, post_date: finalDate, backdateStatus };
        }, ${JSON.stringify({ id: created.id, backdate: args.backdate, postDateIso })});
      }`;
      const pubRes = parsePlaywrightResult(
        runCmd('playwright-cli', ['-s=ac', 'run-code', pubCode], { cwd: tmpDir })
      );
      result.published = pubRes.is_published;
      result.slug = pubRes.slug;
      result.liveUrl = pubRes.slug ? `${args.substack}/p/${pubRes.slug}` : null;
      result.postDate = pubRes.post_date;
      result.backdateStatus = pubRes.backdateStatus;
    }

    console.log(JSON.stringify(result, null, 2));
  } finally {
    try {
      for (let i = 0; i < createdTabs; i++) {
        runCmd('playwright-cli', ['-s=ac', 'tab-close'], { cwd: tmpDir });
      }
      runCmd('playwright-cli', ['-s=ac', 'detach'], { cwd: tmpDir });
    } catch {}
    try {
      runCmd(ac, ['down', owner]);
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
