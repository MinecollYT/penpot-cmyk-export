# CMYK Export for Penpot

![CMYK Export cover](docs/cover.png)

Penpot plugin for print-ready exports. Soft proof with ICC print profiles, gamut and ink coverage warnings, export as CMYK PDF (vector) or CMYK TIFF with bleed and crop marks. UI in English and German.

Inspired by the Figma plugin [CMYK Exporter](https://www.figma.com/community/plugin/1611079935522633793/cmyk-exporter-icc-profiles-bleed-pdf-tiff-crop-marks).

## Features

- Soft proof with 21 bundled ICC profiles (FOGRA, PSO/ECI, GRACoL, SWOP, Japan Color)
- Warnings for out-of-gamut colors and total ink coverage
- Color overrides with color picker and eyedropper
- Black and gray on K only (optional)
- Export: vector PDF in CMYK, pixel PDF, TIFF, with bleed and crop marks
- Guide layers (bleed, safe area) can be hidden on export
- Settings are saved per board

## Install

1. In Penpot open the plugin manager (`Ctrl+Alt+P`).
2. Enter `https://minecollyt.github.io/penpot-cmyk-export/manifest.json` and click Install.

Your designs are not uploaded anywhere: all conversion runs in your browser, GitHub Pages only serves the plugin files.

### Self-hosting

The plugin is a static site. Penpot loads it from a `manifest.json` URL.

1. Host it, e.g. with Docker:
   ```
   docker build -t penpot-cmyk .
   docker run -d -p 8093:80 penpot-cmyk
   ```
   Or serve the folder with any web server that sends `Access-Control-Allow-Origin: *` (see `Dockerfile` for the nginx config).
2. In Penpot open the plugin manager (`Ctrl+Alt+P`).
3. Enter `https://<your-host>/manifest.json` and click Install.

Penpot on HTTPS needs the plugin on HTTPS too.

## Credits

- Color management: [Little CMS](https://www.littlecms.com/) via [lcms-wasm](https://github.com/mattdesl/lcms-wasm) (MIT)
- ICC profiles: see [profiles/LICENSES.md](profiles/LICENSES.md). The profiles are not covered by this repository's license.

Made by [Jonas Leiner](https://github.com/MinecollYT).

## License

MIT with Commons Clause: free to use, modify and share, also commercially, but you may not sell the plugin or a service whose value mainly comes from it. See [LICENSE](LICENSE).

## AI Disclaimer

This plugin was made with claude but was tested by a normal human :)
