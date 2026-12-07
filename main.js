'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  FileSystemAdapter,
  MarkdownRenderer,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting
} = require('obsidian');

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'tif',
  'tiff',
  'avif',
  'heic',
  'heif'
]);

const DEFAULT_SETTINGS = {
  pandocPath: '',
  referenceDocPath: '',
  outputFolder: '',
  extraArgs: '--wrap=none',
  customCSSFile: ''
};

const OVERWRITE_CHOICE = 'overwrite';
const RENAME_CHOICE = 'rename';
const CANCEL_CHOICE = 'cancel';

// ---------------------------------------------------------------------------
// Overwrite confirmation dialog with three choices: overwrite, save under a
// new name, or cancel.
// - Default focus is on Cancel, so Enter never triggers the overwrite.
// - Esc, clicking the backdrop or closing the dialog all resolve to CANCEL_CHOICE.
// - `items` lists the affected paths so the user can see exactly what is hit.
// ---------------------------------------------------------------------------
function createConfirmOverwrite(ModalClass) {
  return function confirmOverwrite(app, options) {
    const {
      title,
      detail,
      confirmText = 'Overwrite',
      renameText = 'Save as new file',
      cancelText = 'Cancel',
      items = null,
      maxItems = 12
    } = options || {};

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const modal = new ModalClass(app);
      modal.onOpen = () => {
        const { contentEl, titleEl } = modal;
        titleEl.setText(title || 'Target file already exists');
        contentEl.empty();

        if (detail) {
          contentEl.createEl('p', { text: detail });
        }

        if (Array.isArray(items) && items.length > 0) {
          const shown = items.slice(0, maxItems);
          const list = contentEl.createEl('ul');
          for (const item of shown) {
            list.createEl('li', { text: String(item) });
          }
          if (items.length > shown.length) {
            contentEl.createEl('p', {
              text: `… and ${items.length - shown.length} more (${items.length} in total)`,
            });
          }
        }

        const buttons = contentEl.createDiv({ cls: 'modal-button-container' });

        const cancelBtn = buttons.createEl('button', { text: cancelText });
        cancelBtn.addEventListener('click', () => {
          finish(CANCEL_CHOICE);
          modal.close();
        });

        const renameBtn = buttons.createEl('button', { text: renameText });
        renameBtn.addEventListener('click', () => {
          finish(RENAME_CHOICE);
          modal.close();
        });

        const confirmBtn = buttons.createEl('button', { text: confirmText });
        confirmBtn.classList.add('mod-warning');
        confirmBtn.addEventListener('click', () => {
          finish(OVERWRITE_CHOICE);
          modal.close();
        });

        // Keep default focus on Cancel: Enter must not trigger the overwrite.
        window.setTimeout(() => cancelBtn.focus(), 0);
      };
      modal.onClose = () => {
        modal.contentEl.empty();
        finish(CANCEL_CHOICE);
      };
      modal.open();
    });
  };
}

const confirmOverwrite = createConfirmOverwrite(Modal);

// Read-only report dialog: shows structured failure reasons to the user instead of only logging them.
function showReportModal(app, options) {
  const { title, detail, items = null, maxItems = 20, closeText = 'Close' } = options || {};

  const modal = new Modal(app);
  modal.onOpen = () => {
    const { contentEl, titleEl } = modal;
    titleEl.setText(title || 'Details');
    contentEl.empty();

    if (detail) {
      contentEl.createEl('p', { text: detail });
    }

    if (Array.isArray(items) && items.length > 0) {
      const shown = items.slice(0, maxItems);
      const list = contentEl.createEl('ul');
      for (const item of shown) {
        list.createEl('li', { text: String(item) });
      }
      if (items.length > shown.length) {
        contentEl.createEl('p', {
          text: `… and ${items.length - shown.length} more (${items.length} in total)`
        });
      }
    }

    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    const closeBtn = buttons.createEl('button', { text: closeText });
    closeBtn.addEventListener('click', () => modal.close());
    window.setTimeout(() => closeBtn.focus(), 0);
  };
  modal.onClose = () => {
    modal.contentEl.empty();
  };
  modal.open();
}

class SafePandocDocxPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());

    this.addCommand({
      id: 'export-current-note-to-docx',
      name: 'Export current note to DOCX (safe images)',
      callback: async () => {
        await this.exportCurrentNoteToDocx();
      }
    });

    this.addSettingTab(new SafePandocDocxSettingTab(this.app, this));
  }

  async exportCurrentNoteToDocx() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice('Open a Markdown note first.');
      return;
    }

    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) {
      new Notice('This plugin requires the desktop file system adapter.');
      return;
    }

    // All path settings share one failure policy: if any is invalid, stop the export and explain why.
    const settingProblems = this.collectSettingProblems();
    if (settingProblems.length > 0) {
      this.reportBlockingProblems(
        'Export stopped: invalid path in settings',
        'The following settings point to paths that cannot be used. Fix them in Settings → Safe Pandoc DOCX Export, then export again.',
        settingProblems.map((problem) => `${problem.name}: ${problem.message} (current value: ${problem.value})`)
      );
      return;
    }

    const sourcePath = this.app.vault.adapter.getFullPath(file.path);
    let outputPath = this.getOutputPath(file);
    const markdown = await this.app.vault.cachedRead(file);
    const preflight = await this.preflightAttachments(markdown, file.path);

    if (preflight.missing.length > 0) {
      console.warn('[Safe Pandoc DOCX Export] Missing attachments', preflight.missing);
      this.reportBlockingProblems(
        `Export stopped: ${preflight.missing.length} embed(s) could not be resolved`,
        'No matching file was found in the vault for these embeds. Fix the links, put the files back into the vault, or remove the embeds from the note, then try again.',
        preflight.missing.map((item) => `${item.raw}  →  ${item.type === 'wikilink' ? item.link : item.target}`)
      );
      return;
    }

    if (preflight.nonImageEmbeds.length > 0) {
      new Notice(`Found ${preflight.nonImageEmbeds.length} non-image embed(s). They may render as links in DOCX.`, 6000);
    }

    // Never overwrite an existing DOCX silently: let the user choose overwrite, save as new file, or cancel.
    const resolved = await this.resolveOutputConflict(outputPath);
    if (resolved === null) {
      new Notice('Export cancelled.');
      return;
    }
    outputPath = resolved;

    const progress = new Notice('Rendering the note and exporting with Pandoc…', 0);

    try {
      const html = await this.renderNoteToHtml(markdown, sourcePath, file.path);
      await this.runPandoc(html, outputPath, file.basename);
      progress.hide();
      new Notice(`DOCX exported: ${path.basename(outputPath)}`, 6000);
    } catch (error) {
      progress.hide();
      console.error('[Safe Pandoc DOCX Export] Export failed', error);
      new Notice(`DOCX export failed: ${error.message || String(error)}`, 10000);
    }
  }

  reportBlockingProblems(title, detail, items) {
    showReportModal(this.app, { title, detail, items });
  }

  getOutputPath(file) {
    const adapter = this.app.vault.adapter;
    const outputFolder = this.settings.outputFolder.trim();
    const baseName = file.basename + '.docx';

    if (outputFolder) {
      return path.join(outputFolder, baseName);
    }

    const notePath = adapter.getFullPath(file.path);
    return path.join(path.dirname(notePath), baseName);
  }

  // Returns null when the user cancels; otherwise the absolute path to write to.
  async resolveOutputConflict(outputPath) {
    if (!fs.existsSync(outputPath)) {
      return outputPath;
    }

    let stat = null;
    try {
      stat = await fs.promises.stat(outputPath);
    } catch (error) {
      console.warn('[Safe Pandoc DOCX Export] failed to stat existing output', error);
    }

    const details = [`Target file already exists: ${outputPath}`];
    if (stat && stat.isFile()) {
      details.push(`Size: ${formatFileSize(stat.size)}; modified: ${formatLocalDateTime(stat.mtime)}`);
    } else if (stat && stat.isDirectory()) {
      details.push('Note: this path is currently a folder.');
    }

    const alternatePath = this.findAvailableOutputPath(outputPath);
    const choice = await confirmOverwrite(this.app, {
      title: 'Export target already exists',
      detail: details.join('\n'),
      confirmText: 'Overwrite',
      renameText: `Save as ${path.basename(alternatePath)}`,
      cancelText: 'Cancel',
      items: [outputPath]
    });

    if (choice === OVERWRITE_CHOICE) {
      return outputPath;
    }
    if (choice === RENAME_CHOICE) {
      return alternatePath;
    }
    return null;
  }

  findAvailableOutputPath(outputPath) {
    if (!fs.existsSync(outputPath)) {
      return outputPath;
    }

    const directory = path.dirname(outputPath);
    const extension = path.extname(outputPath);
    const base = path.basename(outputPath, extension);

    for (let index = 1; index < 1000; index += 1) {
      const candidate = path.join(directory, `${base}-${index}${extension}`);
      if (!fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return path.join(directory, `${base}-${Date.now()}${extension}`);
  }

  // Shared validation for path settings: a missing path or the wrong type is a failure that stops the export.
  collectSettingProblems() {
    const problems = [];

    const check = (name, value, kind) => {
      const trimmed = String(value || '').trim();
      if (!trimmed) {
        return;
      }

      let stat = null;
      try {
        stat = fs.statSync(trimmed);
      } catch (error) {
        problems.push({ name, value: trimmed, message: 'path does not exist' });
        return;
      }

      if (kind === 'file' && !stat.isFile()) {
        problems.push({ name, value: trimmed, message: 'not a file' });
      }
      if (kind === 'dir' && !stat.isDirectory()) {
        problems.push({ name, value: trimmed, message: 'not a folder' });
      }
    };

    check('Pandoc path', this.settings.pandocPath, 'file');
    check('Reference DOCX path', this.settings.referenceDocPath, 'file');
    check('Output folder', this.settings.outputFolder, 'dir');
    check('Custom CSS file', this.settings.customCSSFile, 'file');

    return problems;
  }

  describePandocNotFound() {
    const configured = this.settings.pandocPath.trim();
    const current = configured
      ? `is set to "${configured}"`
      : 'is empty (pandoc is looked up on the system PATH)';
    return [
      'Pandoc executable not found; export stopped.',
      `The "Pandoc path" setting ${current}.`,
      'Install Pandoc (https://pandoc.org/installing.html) if needed, then enter its absolute path in Settings → Safe Pandoc DOCX Export → Pandoc path.',
      'Run "which pandoc" (macOS/Linux) or "where pandoc" (Windows) in a terminal to find it.'
    ].join(' ');
  }

  async preflightAttachments(markdown, notePath) {
    const normalizedMarkdown = stripCodeLikeRegions(markdown);
    const missing = [];
    const nonImageEmbeds = [];

    for (const embed of collectWikilinkEmbeds(normalizedMarkdown)) {
      const target = this.app.metadataCache.getFirstLinkpathDest(embed.link, notePath);
      if (!target) {
        missing.push({ type: 'wikilink', raw: embed.raw, link: embed.link });
        continue;
      }

      if (!isImagePath(target.path)) {
        nonImageEmbeds.push({ type: 'wikilink', raw: embed.raw, path: target.path });
      }
    }

    for (const embed of collectMarkdownImages(normalizedMarkdown)) {
      const resolved = this.resolveMarkdownAsset(embed.target, notePath);
      if (!resolved.found) {
        missing.push({ type: 'markdown', raw: embed.raw, target: embed.target });
        continue;
      }

      if (!isImagePath(resolved.path)) {
        nonImageEmbeds.push({ type: 'markdown', raw: embed.raw, path: resolved.path });
      }
    }

    return { missing, nonImageEmbeds };
  }

  resolveMarkdownAsset(target, notePath) {
    const cleaned = stripMarkdownLinkDestination(target);
    if (!cleaned || isRemoteResource(cleaned) || cleaned.startsWith('data:')) {
      return { found: true, path: cleaned };
    }

    const decoded = decodeURIComponentSafe(cleaned);
    const vault = this.app.vault;
    const adapter = this.app.vault.adapter;
    const noteDir = path.posix.dirname(notePath);
    const obsidianResolved = this.app.metadataCache.getFirstLinkpathDest(decoded, notePath);

    if (obsidianResolved && obsidianResolved.path) {
      return {
        found: true,
        path: obsidianResolved.path,
        absolutePath: adapter.getFullPath(obsidianResolved.path)
      };
    }

    let candidatePath = decoded;

    if (!path.posix.isAbsolute(candidatePath)) {
      candidatePath = path.posix.normalize(path.posix.join(noteDir, candidatePath));
    } else {
      candidatePath = candidatePath.replace(/^\/+/, '');
    }

    const abstract = vault.getAbstractFileByPath(candidatePath);
    if (abstract && abstract.path) {
      return { found: true, path: abstract.path, absolutePath: adapter.getFullPath(abstract.path) };
    }

    const absoluteCandidate = adapter.getFullPath(candidatePath);
    if (fs.existsSync(absoluteCandidate)) {
      return { found: true, path: candidatePath, absolutePath: absoluteCandidate };
    }

    return { found: false, path: candidatePath };
  }

  async renderNoteToHtml(markdown, sourcePath, notePath) {
    const wrapper = document.body.createDiv({ cls: 'safe-pandoc-docx-render-host' });

    try {
      await MarkdownRenderer.renderMarkdown(markdown, wrapper, path.dirname(sourcePath), this);
      this.rewriteRenderedImages(wrapper, notePath);
      const title = path.basename(sourcePath, path.extname(sourcePath));
      const customCss = await this.loadCustomCss();
      // Read-only: serialize the rendered note so Pandoc can convert it. Nothing is assigned to innerHTML.
      return buildStandaloneHtml(title, wrapper.innerHTML, customCss);
    } finally {
      wrapper.remove();
    }
  }

  getPandocPluginDataPath() {
    return path.join(this.app.vault.adapter.getBasePath(), this.app.vault.configDir, 'plugins', 'obsidian-pandoc', 'data.json');
  }

  async getEffectiveCustomCssFile() {
    if (this.settings.customCSSFile.trim()) {
      return { file: this.settings.customCSSFile.trim(), source: 'plugin-setting' };
    }

    try {
      const raw = await fs.promises.readFile(this.getPandocPluginDataPath(), 'utf8');
      const data = JSON.parse(raw);
      if (typeof data.customCSSFile === 'string' && data.customCSSFile.trim()) {
        return { file: data.customCSSFile.trim(), source: 'obsidian-pandoc' };
      }
    } catch (error) {
      // The Pandoc plugin is optional; no fallback CSS when its settings cannot be read.
    }

    return { file: '', source: '' };
  }

  async loadCustomCss() {
    const effective = await this.getEffectiveCustomCssFile();
    if (!effective.file) {
      return '';
    }

    const candidates = [effective.file];
    if (!path.isAbsolute(effective.file)) {
      candidates.push(path.join(this.app.vault.adapter.getBasePath(), effective.file));
    }

    for (const candidate of candidates) {
      try {
        return await fs.promises.readFile(candidate, 'utf8');
      } catch (error) {
      }
    }

    // Same policy as the other path settings: if the file cannot be read, stop and say where the value came from.
    const origin = effective.source === 'obsidian-pandoc'
      ? `The value comes from the Pandoc plugin settings: ${this.getPandocPluginDataPath()}`
      : 'The value comes from the "Custom CSS file" setting of this plugin';
    throw new Error(
      `CSS file is missing or unreadable; export stopped. ${origin}; current value: "${effective.file}". ` +
      'Fix it in Settings → Safe Pandoc DOCX Export → Custom CSS file, or clear that setting to reuse the Pandoc plugin setting.'
    );
  }

  rewriteRenderedImages(wrapper, notePath) {
    const prefix = 'app://obsidian.md/';
    const localPrefix = 'app://local/';
    const adapter = this.app.vault.adapter;

    for (const span of Array.from(wrapper.querySelectorAll('span.internal-embed, span[src]'))) {
      const src = span.getAttribute('src') || '';
      if (!src || !isImagePath(src)) {
        continue;
      }

      const resolved = this.resolveMarkdownAsset(src, notePath);
      const img = document.createElement('img');
      img.setAttribute('alt', path.basename(src));
      if (resolved.found && resolved.absolutePath) {
        img.setAttribute('src', resolved.absolutePath);
      } else {
        img.setAttribute('src', decodeURIComponentSafe(src));
      }

      span.replaceWith(img);
    }

    for (const img of Array.from(wrapper.querySelectorAll('img'))) {
      const src = img.getAttribute('src') || '';

      if (src.startsWith(prefix)) {
        const decoded = decodeURIComponentSafe(src.substring(prefix.length));
        img.setAttribute('src', adapter.getFullPath(decoded));
        continue;
      }

      if (src.startsWith(localPrefix)) {
        const decoded = decodeURIComponentSafe(src.substring(localPrefix.length));
        const resolved = this.resolveMarkdownAsset(decoded, notePath);
        if (resolved.found && resolved.absolutePath) {
          img.setAttribute('src', resolved.absolutePath);
        }
        continue;
      }

      if (src.startsWith('data:') || isRemoteResource(src)) {
        continue;
      }

      const cleaned = decodeURIComponentSafe(src);
      if (path.isAbsolute(cleaned) && fs.existsSync(cleaned)) {
        img.setAttribute('src', cleaned);
        continue;
      }

      const resolved = this.resolveMarkdownAsset(cleaned, notePath);
      if (resolved.found && resolved.absolutePath) {
        img.setAttribute('src', resolved.absolutePath);
      }
    }
  }

  async runPandoc(html, outputPath, fileBaseName) {
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    const debugHtmlPath = path.join(os.tmpdir(), `${fileBaseName}.safe-pandoc-debug.html`);
    await fs.promises.writeFile(debugHtmlPath, html, 'utf8');

    const args = [
      '--from',
      'html',
      '--to',
      'docx',
      '--output',
      outputPath
    ];

    if (this.settings.referenceDocPath.trim()) {
      args.push('--reference-doc', this.settings.referenceDocPath.trim());
    }

    for (const arg of splitArgs(this.settings.extraArgs)) {
      args.push(arg);
    }

    await new Promise((resolve, reject) => {
      const child = spawn(this.settings.pandocPath.trim() || 'pandoc', args, {
        cwd: this.app.vault.adapter.getBasePath(),
        env: process.env
      });

      let stderr = '';
      child.stdin.write(html);
      child.stdin.end();

      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });

      child.on('error', (error) => {
        const code = error && error.code;
        if (code === 'ENOENT' || code === 'EACCES' || code === 'EISDIR' || code === 'EPERM') {
          reject(new Error(this.describePandocNotFound()));
          return;
        }
        reject(error);
      });

      child.on('close', (code) => {
        if (code === 0) {
          resolve();
          return;
        }

        reject(new Error(stderr.trim() || `Pandoc exited with code ${code}`));
      });
    });
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class SafePandocDocxSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  addPathSetting(containerEl, config) {
    const { name, desc, placeholder, key, kind, notFoundText, wrongTypeText } = config;
    const setting = new Setting(containerEl).setName(name).setDesc(desc);

    const validate = () => {
      const value = String(this.plugin.settings[key] || '').trim();
      let message = '';
      if (value) {
        let stat = null;
        try {
          stat = fs.statSync(value);
        } catch (error) {
          message = notFoundText(value);
        }
        if (!message && stat) {
          if (kind === 'file' && !stat.isFile()) {
            message = wrongTypeText(value);
          }
          if (kind === 'dir' && !stat.isDirectory()) {
            message = wrongTypeText(value);
          }
        }
      }
      renderSettingError(setting, message);
    };

    setting.addText((text) => text
      .setPlaceholder(placeholder)
      .setValue(this.plugin.settings[key])
      .onChange(async (value) => {
        this.plugin.settings[key] = value.trim();
        await this.plugin.saveSettings();
        validate();
      }));

    validate();
    return setting;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    this.addPathSetting(containerEl, {
      name: 'Pandoc path',
      desc: 'Absolute path to the Pandoc executable. Leave blank to look up pandoc on the system PATH. Find it with "which pandoc" (macOS/Linux) or "where pandoc" (Windows).',
      placeholder: '/usr/local/bin/pandoc',
      key: 'pandocPath',
      kind: 'file',
      notFoundText: (value) => `Path does not exist: ${value}`,
      wrongTypeText: (value) => `Not an executable file: ${value}`
    });

    this.addPathSetting(containerEl, {
      name: 'Reference DOCX path',
      desc: 'Optional template DOCX for Word styles. Leave blank to disable. Export stops if the path does not exist.',
      placeholder: '/absolute/path/to/template.docx',
      key: 'referenceDocPath',
      kind: 'file',
      notFoundText: (value) => `Path does not exist: ${value}`,
      wrongTypeText: (value) => `Not a file: ${value}`
    });

    this.addPathSetting(containerEl, {
      name: 'Output folder',
      desc: 'Optional absolute output folder. Leave blank to export next to the note. The folder must already exist; the plugin will not create it.',
      placeholder: 'same folder as note',
      key: 'outputFolder',
      kind: 'dir',
      notFoundText: (value) => `Folder does not exist: ${value}`,
      wrongTypeText: (value) => `Not a folder: ${value}`
    });

    new Setting(containerEl)
      .setName('Extra Pandoc arguments')
      .setDesc('Optional extra arguments, one command-line string. Quoted values are supported.')
      .addTextArea((text) => text
        .setPlaceholder('--wrap=none')
        .setValue(this.plugin.settings.extraArgs)
        .onChange(async (value) => {
          this.plugin.settings.extraArgs = value;
          await this.plugin.saveSettings();
        }));

    this.addPathSetting(containerEl, {
      name: 'Custom CSS file',
      desc: 'Optional CSS applied to the rendered HTML before conversion. Absolute path, or a path relative to the vault root. Leave blank to reuse the custom CSS file of the Pandoc plugin, if installed. Export stops if the configured file cannot be read.',
      placeholder: 'styles/export.css',
      key: 'customCSSFile',
      kind: 'file',
      notFoundText: (value) => `Path does not exist: ${value}`,
      wrongTypeText: (value) => `Not a file: ${value}`
    });
  }
}

// Show path validation errors under the setting description right away instead of failing at export time.
function renderSettingError(setting, message) {
  const existing = setting.descEl.querySelector('.safe-pandoc-setting-error');
  if (existing) {
    existing.remove();
  }
  if (!message) {
    return;
  }

  const errorEl = setting.descEl.createDiv({ cls: 'safe-pandoc-setting-error' });
  errorEl.setText(message);
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return 'unknown';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Only used to show the modified time of an existing file in the dialog, in the local time zone.
function formatLocalDateTime(date) {
  try {
    return date.toLocaleString('sv-SE', { hour12: false });
  } catch (error) {
    return date.toISOString();
  }
}

function collectWikilinkEmbeds(markdown) {
  const results = [];
  const pattern = /!\[\[([^\]]+)\]\]/g;
  let match;

  while ((match = pattern.exec(markdown)) !== null) {
    const raw = match[0];
    const inner = match[1].trim();
    const pipeIndex = inner.indexOf('|');
    const link = (pipeIndex === -1 ? inner : inner.slice(0, pipeIndex)).split('#')[0].trim();
    if (link) {
      results.push({ raw, link });
    }
  }

  return results;
}

function collectMarkdownImages(markdown) {
  const results = [];
  const pattern = /!\[[^\]]*]\(([^)\n]+)\)/g;
  let match;

  while ((match = pattern.exec(markdown)) !== null) {
    results.push({ raw: match[0], target: match[1].trim() });
  }

  return results;
}

function stripCodeLikeRegions(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
}

function stripMarkdownLinkDestination(destination) {
  let value = destination.trim();
  if (value.startsWith('<') && value.endsWith('>')) {
    value = value.slice(1, -1).trim();
  }

  const quotedTitle = value.match(/^(.+?)\s+("[^"]*"|'[^']*')$/);
  if (quotedTitle) {
    value = quotedTitle[1];
  }

  return value.trim();
}

function splitArgs(input) {
  const args = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (const char of input || '') {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === '\'') {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (current) {
    args.push(current);
  }

  return args;
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    return value;
  }
}

function isImagePath(filePath) {
  const ext = path.extname(filePath || '').replace('.', '').toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

function isRemoteResource(value) {
  return /^https?:\/\//i.test(value);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildStandaloneHtml(title, body, customCss = '') {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  ${customCss ? `<style>\n${customCss}\n</style>` : ''}
</head>
<body>
${body}
</body>
</html>`;
}

module.exports = SafePandocDocxPlugin;