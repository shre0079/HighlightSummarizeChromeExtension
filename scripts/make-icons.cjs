const sharp = require('sharp');
const path = require('node:path');
const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
<rect x="4" y="4" width="120" height="120" rx="26" fill="#1C1B1A"/>
<rect x="24" y="38" width="80" height="12" rx="6" fill="#FFFEFA"/>
<rect x="22" y="70" width="68" height="24" rx="5" fill="#FFE34D"/>
</svg>`);
for (const size of [16, 32, 48, 128]) {
  sharp(svg, { density: 288 }).resize(size, size).png().toFile(path.join(__dirname, '..', 'extension', 'icons', `icon${size}.png`));
}
