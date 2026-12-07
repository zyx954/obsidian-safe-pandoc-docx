# Safe Pandoc DOCX Export

Export the current note to a Word document (DOCX) with Pandoc, with embedded images resolved the same way your vault resolves them.

![Screenshot](assets/screenshot.png)

## Requirements

**Install [Pandoc](https://pandoc.org/installing.html) first.** This plugin does not bundle Pandoc; it runs the Pandoc executable installed on your computer. Desktop only.

After installing, find the executable with `which pandoc` (macOS/Linux) or `where pandoc` (Windows) and enter that path in the plugin settings. Leaving the setting blank looks up `pandoc` on the system PATH, but desktop apps on macOS often do not see your shell PATH, so an absolute path is the reliable choice.

## Features

- **Images that survive export**: the note is rendered with the built-in Markdown renderer, and every image embed (`![[image.png]]`, `![](path/to/image.png)`, URL-encoded paths) is rewritten to its real file path before Pandoc converts it.
- **Checks before export**: embeds that point to missing files stop the export and are listed in a dialog, so you do not get a DOCX with silently missing images. Non-image embeds trigger a warning.
- **No silent overwrite**: if the DOCX already exists you choose to overwrite it, save under a new name (`Note-1.docx`), or cancel.
- **Word templates**: use a reference DOCX to apply your Word styles.
- **Custom CSS**: style the intermediate HTML before conversion.
- Path settings are validated as you type and again before each export.

## Usage

Open a note and run **Safe Pandoc DOCX Export: Export current note to DOCX (safe images)** from the Command palette. The DOCX is written next to the note, or into the output folder you configured.

## Settings

| Setting | Description |
| --- | --- |
| Pandoc path | Absolute path to the Pandoc executable. Blank = look up `pandoc` on the system PATH. |
| Reference DOCX path | Optional Word template passed to Pandoc as `--reference-doc`. |
| Output folder | Optional absolute folder for exported files. Blank = same folder as the note. The folder must already exist. |
| Extra Pandoc arguments | Extra command-line arguments, as one string. Quoted values are supported. Default: `--wrap=none`. |
| Custom CSS file | Optional CSS file, absolute or relative to the vault root. Blank = reuse the custom CSS file configured in the [Pandoc plugin](https://github.com/OliverBalfour/obsidian-pandoc), if it is installed. |

## Data and privacy

- No network requests. Conversion runs locally through your Pandoc installation.
- Settings are stored in the plugin's `data.json` in your vault's configuration folder.
- If the Custom CSS file setting is blank, the plugin reads the Pandoc plugin's `data.json` (only the `customCSSFile` value) from your vault's configuration folder.
- For troubleshooting, a copy of the intermediate HTML is written to your system's temporary folder as `<note name>.safe-pandoc-debug.html` on each export.
- The plugin reads the rendered note's `innerHTML` to hand it to Pandoc. It never assigns HTML to the page.

## Installation

From Obsidian: **Settings → Community plugins → Browse**, search for "Safe Pandoc DOCX Export".

Manual: download `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/.obsidian/plugins/safe-pandoc-docx/`, then enable the plugin.

## License

[MIT](LICENSE)
