// A deck (a page of the slides type) as a PowerPoint file. Its text, bullets, columns,
// tables and notes are PowerPoint's own, so they can be edited there; nothing is a picture
// but the pictures. A .pptx is a zip of XML parts (ECMA-376), written here directly.
import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
import { deckSlides } from '../public/slide-draw.js';

export const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

// Slides are laid out in the deck's own 1280 by 720 pixels (public/slide.css).
const EMU = 9525, WIDTH = 1280, HEIGHT = 720, LEFT = 80, TOP = 64, INNER = WIDTH - 2 * LEFT, GAP = 22;
const COLOR = { fg: '1D1D1F', text: '3D3D42', mute: '6B6B73', line: 'DEDCD8', accent: '284B63', soft: 'EEF1F3' };
const FONT = 'Arial', MONO = 'Courier New';
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// XML 1.0 has no way to write most control characters, nor half a surrogate pair.
const xml = (s) => String(s).toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const emu = (px) => Math.round(px * EMU);
const points = (px) => Math.round(px * 75); // hundredths of a point

// --- text ---------------------------------------------------------------------------------
const run = (text, { size, color = COLOR.text, bold, font }) => `<a:r><a:rPr lang="en-US" sz="${points(size)}"${bold ? ' b="1"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill>${font ? `<a:latin typeface="${font}"/><a:cs typeface="${font}"/>` : ''}</a:rPr><a:t>${xml(text)}</a:t></a:r>`;
const paragraph = (text, style) => {
  const { bullet, align, size, before = 0 } = style;
  const indent = Math.round(size * 1.1);
  return `<a:p><a:pPr${bullet ? ` marL="${emu(indent)}" indent="-${emu(indent)}"` : ''}${align ? ` algn="${align}"` : ''}>${before ? `<a:spcBef><a:spcPts val="${points(before)}"/></a:spcBef>` : ''}${bullet ? `<a:buClr><a:srgbClr val="${COLOR.accent}"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/>` : '<a:buNone/>'}</a:pPr>${text === '' ? `<a:endParaRPr lang="en-US" sz="${points(size)}"/>` : run(text, style)}</a:p>`;
};
/** Roughly how many lines text takes in this width: PowerPoint lays it out itself, this places what follows. */
function lines(text, width, size, perChar = .53) {
  const fit = Math.max(1, Math.floor(width / (size * perChar)));
  return String(text).split('\n').reduce((n, line) => {
    let count = 1, used = 0;
    for (const word of line.split(' ')) {
      const length = [...word].reduce((w, c) => w + (c.codePointAt(0) > 0x2e80 ? 1.9 : 1), 0);
      if (used && used + 1 + length > fit) { count += 1; used = 0; }
      used += (used ? 1 : 0) + length;
      if (used > fit) { count += Math.ceil(used / fit) - 1; used = used % fit || fit; }
    }
    return n + count;
  }, 0);
}
/** A text block: { height, draw(box) }. `texts` are its paragraphs. */
function textBlock(name, texts, style, width = INNER) {
  const { size, line = 1.2, before = 0, bullet, pad = 0, char } = style;
  const inner = width - 2 * pad - (bullet ? size * 1.1 : 0);
  const height = texts.reduce((h, t, i) => h + lines(t, inner, size, char) * size * line + (i ? before : 0), 2 * pad);
  const body = texts.flatMap((t, i) => String(t).split('\n').map((part, k) => paragraph(part, { ...style, bullet: bullet && k === 0, before: i && k === 0 ? before : 0 }))).join('');
  return { height, draw: (box) => shape(name, box, body, style) };
}
function shape(name, { x, y, w, h, id }, body, { pad = 0, fill, title } = {}) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xml(name)}"/><p:cNvSpPr${title ? '><a:spLocks noGrp="1"/></p:cNvSpPr>' : ' txBox="1"/>'}<p:nvPr>${title ? '<p:ph type="title"/>' : ''}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>'}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="${emu(pad)}" tIns="${emu(pad)}" rIns="${emu(pad)}" bIns="${emu(pad)}" anchor="t"><a:normAutofit/></a:bodyPr><a:lstStyle/>${body}</p:txBody></p:sp>`;
}

// --- tables and pictures -------------------------------------------------------------------
function tableBlock({ columns, rows }) {
  const width = INNER / columns.length, cell = width - 32;
  const numeric = columns.map((_, c) => rows.length > 0 && rows.every((r) => typeof r[c] === 'number'));
  const show = (v) => (v == null ? '' : typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 20 }) : v);
  const all = [columns, ...rows.map((r) => columns.map((_, k) => show(r[k])))];
  const heights = all.map((r, i) => Math.max(...r.map((t) => lines(t, cell, i ? 26 : 21) * (i ? 26 : 21) * 1.2)) + 24);
  const none = ['L', 'R', 'T'].map((s) => `<a:ln${s} w="0"><a:noFill/></a:ln${s}>`).join('');
  const row = (r, i) => `<a:tr h="${emu(heights[i])}">${r.map((t, k) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${String(t).split('\n').map((part) => paragraph(part, { size: i ? 26 : 21, color: i ? COLOR.text : COLOR.mute, bold: !i, align: numeric[k] ? 'r' : undefined })).join('')}</a:txBody><a:tcPr marL="${emu(16)}" marR="${emu(16)}" marT="${emu(12)}" marB="${emu(12)}">${none}<a:lnB w="9525"><a:solidFill><a:srgbClr val="${COLOR.line}"/></a:solidFill></a:lnB><a:noFill/></a:tcPr></a:tc>`).join('')}</a:tr>`;
  return {
    height: heights.reduce((a, b) => a + b, 0),
    draw: ({ x, y, w, h, id }) => `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${columns.map(() => `<a:gridCol w="${emu(width)}"/>`).join('')}</a:tblGrid>${all.map(row).join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
  };
}

/** { ext, width, height } of an image PowerPoint can open, from its bytes; null for any other. */
export function imageInfo(bytes) {
  if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) return { ext: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length > 10 && bytes.toString('latin1', 0, 4) === 'GIF8') return { ext: 'gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8) {
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff;) {
      const marker = bytes[i + 1];
      if (marker === 0xff) { i += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { ext: 'jpeg', width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
      i += 2 + bytes.readUInt16BE(i + 2);
    }
  }
  return null;
}
function pictureBlock(image, info, height, rel) {
  return {
    height,
    draw: ({ x, y, w, h, id }) => {
      const k = Math.min(w / info.width, h / info.height, 1), cw = info.width * k, ch = info.height * k;
      return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture" descr="${xml(image.alt ?? '')}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${emu(x + (w - cw) / 2)}" y="${emu(y + (h - ch) / 2)}"/><a:ext cx="${emu(cw)}" cy="${emu(ch)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
    },
  };
}

// --- one slide ------------------------------------------------------------------------------
function slideShapes(s, i, picture) {
  const blocks = [], add = (...args) => blocks.push(textBlock(...args));
  const bold = { bold: true, color: COLOR.fg };
  if (s.kicker) add('Label', [s.kicker.toUpperCase()], { size: 20, bold: true, color: COLOR.accent, char: .7 });
  if (s.stat) add('Big number', [s.stat], { size: 150, line: 1.05, bold: true, color: COLOR.accent, char: .58 });
  if (s.title) add('Title', [s.title], { size: i === 0 ? 76 : 50, line: 1.15, ...bold, title: true, char: .52 });
  if (s.subtitle) add('Subtitle', [s.subtitle], { size: 30, color: COLOR.mute });
  if (s.author || s.date) add('Byline', [[s.author, s.date].filter(Boolean).join(' · ')], { size: 22, color: COLOR.mute });
  if (s.quote) add('Quote', [s.quote], { size: 46, line: 1.25, color: COLOR.fg });
  if (s.source) add('Source', [`— ${s.source}`], { size: 24, color: COLOR.mute });
  if (s.text) add('Text', [s.text], { size: 30, line: 1.3 });
  if (s.bullets?.length) add('Bullets', s.bullets, { size: 30, line: 1.25, before: 14, bullet: true });
  if (s.columns?.length) {
    const gap = 44, width = (INNER - gap * (s.columns.length - 1)) / s.columns.length;
    const cols = s.columns.map((c) => [
      c.title && textBlock('Column heading', [c.title], { size: 30, ...bold, char: .57 }, width),
      c.text && textBlock('Column text', [c.text], { size: 25, line: 1.3 }, width),
      c.bullets?.length && textBlock('Column bullets', c.bullets, { size: 25, line: 1.25, before: 14, bullet: true }, width),
    ].filter(Boolean));
    const tall = (parts) => parts.reduce((h, p, k) => h + p.height + (k ? 12 : 0), 0);
    blocks.push({
      height: Math.max(0, ...cols.map(tall)),
      parts: (x, y) => cols.flatMap((parts, k) => { let top = y; return parts.map((p) => { const box = { p, x: x + k * (width + gap), y: top, w: width, h: p.height }; top += p.height + 12; return box; }); }),
    });
  }
  if (s.code) add('Code', [s.code], { size: 23, line: 1.4, pad: 26, fill: COLOR.soft, color: COLOR.fg, font: MONO, char: .601 });
  if (s.table) blocks.push(tableBlock(s.table));
  if (s.image && picture) {
    const caption = s.image.caption ? 40 : 0;
    const used = blocks.reduce((h, b) => h + b.height + GAP, 0);
    blocks.push(pictureBlock(s.image, picture.info, Math.max(120, HEIGHT - 2 * TOP - used - caption), picture.rel));
    if (caption) add('Caption', [s.image.caption], { size: 20, color: COLOR.mute, align: 'ctr' });
  } else if (s.image) add('Image', [`Image: ${s.image.alt || s.image.src.slice(0, 200)}`], { size: 20, color: COLOR.mute });

  // Centred top to bottom, as the deck is; a slide too full for that starts at the top.
  const total = blocks.reduce((h, b, k) => h + b.height + (k ? GAP : 0), 0);
  let y = Math.max(24, (HEIGHT - total) / 2), id = 2;
  let out = '';
  for (const b of blocks) {
    if (b.parts) for (const { p, ...box } of b.parts(LEFT, y)) out += p.draw({ ...box, id: id++ });
    else out += b.draw({ x: LEFT, y, w: INNER, h: b.height, id: id++ });
    y += b.height + GAP;
  }
  return out;
}

// --- the parts around the slides ------------------------------------------------------------
const TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const MAP = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const relationships = (list) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type.startsWith('http') ? type : `${REL}/${type}`}" Target="${target}"/>`).join('')}</Relationships>`;
const theme = () => {
  const color = (name, value) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
  const font = (name) => `<a:${name}><a:latin typeface="${FONT}"/><a:ea typeface=""/><a:cs typeface=""/></a:${name}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>', line = `<a:ln w="9525">${fill}</a:ln>`, effect = '<a:effectStyle><a:effectLst/></a:effectStyle>';
  return `${HEAD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Slides"><a:themeElements><a:clrScheme name="Slides">${color('dk1', COLOR.fg)}${color('lt1', 'FFFFFF')}${color('dk2', COLOR.text)}${color('lt2', 'F4F2EF')}${['284B63', '3C6E71', 'B5651D', '7A5C99', '9A3B3B', '6B6B73'].map((c, i) => color(`accent${i + 1}`, c)).join('')}${color('hlink', COLOR.accent)}${color('folHlink', COLOR.mute)}</a:clrScheme><a:fontScheme name="Slides">${font('majorFont')}${font('minorFont')}</a:fontScheme><a:fmtScheme name="Slides"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${line.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${effect.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
};
const titleHolder = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(LEFT)}" y="${emu(TOP)}"/><a:ext cx="${emu(INNER)}" cy="${emu(100)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>`;
const level = (size) => `<a:lvl1pPr algn="l"><a:defRPr sz="${size}"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr>`;
const background = '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>';
const slideMaster = `${HEAD}<p:sldMaster ${NS}><p:cSld>${background}<p:spTree>${TREE}${titleHolder}</p:spTree></p:cSld>${MAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle>${level(3750)}</p:titleStyle><p:bodyStyle>${level(2250)}</p:bodyStyle><p:otherStyle>${level(1800)}</p:otherStyle></p:txStyles></p:sldMaster>`;
const slideLayout = `${HEAD}<p:sldLayout ${NS} type="titleOnly" preserve="1"><p:cSld name="Slide"><p:spTree>${TREE}${titleHolder}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
const notesHolders = (text) => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${text.split('\n').map((t) => `<a:p>${t ? `<a:r><a:rPr lang="en-US"/><a:t>${xml(t)}</a:t></a:r>` : ''}</a:p>`).join('')}</p:txBody></p:sp>`;
const notesMaster = `${HEAD}<p:notesMaster ${NS}><p:cSld>${background}<p:spTree>${TREE}${notesHolders('Notes')}</p:spTree></p:cSld>${MAP}<p:notesStyle>${level(1200)}</p:notesStyle></p:notesMaster>`;

/**
 * The .pptx of a deck's content. `asset(name)`: the bytes of one of this server's images the
 * reader may see, or null. An image from another site isn't fetched: its description stands in.
 */
export function deckPptx(deck, { asset = () => null } = {}) {
  const slides = deckSlides(deck), parts = new Map(), types = [], media = new Map();
  const part = (name, body, type) => { parts.set(name, body); if (type) types.push([`/${name}`, `application/vnd.openxmlformats-officedocument.${type}+xml`]); };
  const mediaFor = (src) => {
    if (media.has(src)) return media.get(src);
    const data = src.match(/^data:image\/[a-z]+;base64,(.*)$/is), own = src.match(/^\/assets\/([^?#]+)/i);
    let bytes = null, found = null;
    try { bytes = data ? Buffer.from(data[1], 'base64') : own ? asset(decodeURIComponent(own[1])) : null; } catch { /* a malformed address */ }
    const info = bytes && imageInfo(bytes);
    if (info?.width && info.height) {
      found = { info, target: `media/image${media.size + 1}.${info.ext}` };
      parts.set(`ppt/${found.target}`, bytes);
    }
    media.set(src, found);
    return found;
  };
  const noted = slides.some((s) => s.notes);
  slides.forEach((s, i) => {
    const n = i + 1, rels = [['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']];
    const image = s.image && mediaFor(s.image.src);
    if (image) rels.push(['rId2', 'image', `../${image.target}`]);
    if (s.notes) {
      rels.push(['rId3', 'notesSlide', `../notesSlides/notesSlide${n}.xml`]);
      part(`ppt/notesSlides/notesSlide${n}.xml`, `${HEAD}<p:notes ${NS}><p:cSld><p:spTree>${TREE}${notesHolders(s.notes)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`, 'presentationml.notesSlide');
      parts.set(`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`, relationships([['rId1', 'notesMaster', '../notesMasters/notesMaster1.xml'], ['rId2', 'slide', `../slides/slide${n}.xml`]]));
    }
    part(`ppt/slides/slide${n}.xml`, `${HEAD}<p:sld ${NS}><p:cSld><p:spTree>${TREE}${slideShapes(s, i, image && { info: image.info, rel: 'rId2' })}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`, 'presentationml.slide');
    parts.set(`ppt/slides/_rels/slide${n}.xml.rels`, relationships(rels));
  });
  part('ppt/slideMasters/slideMaster1.xml', slideMaster, 'presentationml.slideMaster');
  parts.set('ppt/slideMasters/_rels/slideMaster1.xml.rels', relationships([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'theme', '../theme/theme1.xml']]));
  part('ppt/slideLayouts/slideLayout1.xml', slideLayout, 'presentationml.slideLayout');
  parts.set('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relationships([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]));
  part('ppt/theme/theme1.xml', theme(), 'theme');
  if (noted) {
    part('ppt/notesMasters/notesMaster1.xml', notesMaster, 'presentationml.notesMaster');
    parts.set('ppt/notesMasters/_rels/notesMaster1.xml.rels', relationships([['rId1', 'theme', '../theme/theme2.xml']]));
    part('ppt/theme/theme2.xml', theme(), 'theme');
  }
  part('ppt/presentation.xml', `${HEAD}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>${noted ? '<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>' : ''}<p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 10}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${emu(WIDTH)}" cy="${emu(HEIGHT)}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`, 'presentationml.presentation.main');
  parts.set('ppt/_rels/presentation.xml.rels', relationships([['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'], ...(noted ? [['rId2', 'notesMaster', 'notesMasters/notesMaster1.xml']] : []), ['rId3', 'theme', 'theme/theme1.xml'], ...slides.map((_, i) => [`rId${i + 10}`, 'slide', `slides/slide${i + 1}.xml`])]));
  parts.set('docProps/core.xml', `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(deck.title)}</dc:title><dc:creator>${xml(deck.author ?? '')}</dc:creator></cp:coreProperties>`);
  parts.set('_rels/.rels', relationships([['rId1', 'officeDocument', 'ppt/presentation.xml'], ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml']]));
  const contentTypes = `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${['png', 'jpeg', 'gif'].map((e) => `<Default Extension="${e}" ContentType="image/${e}"/>`).join('')}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>${types.map(([name, type]) => `<Override PartName="${name}" ContentType="${type}"/>`).join('')}</Types>`;
  return zip([['[Content_Types].xml', contentTypes], ...parts]);
}

/** A zip of [name, text or bytes], with a fixed date so the same deck makes the same file. */
function zip(entries) {
  const files = [], directory = [];
  let offset = 0;
  for (const [name, body] of entries) {
    const path = Buffer.from(name), data = Buffer.from(body), packed = deflateRawSync(data);
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); head.writeUInt16LE(0x0800, 2); head.writeUInt16LE(8, 4); // version, UTF-8 names, deflate
    head.writeUInt16LE(0, 6); head.writeUInt16LE(0x21, 8); // 1980-01-01
    head.writeUInt32LE(crc32(data), 10); head.writeUInt32LE(packed.length, 14); head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(path.length, 22);
    files.push(Buffer.from('PK\x03\x04', 'latin1'), head, path, packed);
    const entry = Buffer.alloc(16);
    entry.writeUInt32LE(offset, 12);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, entry.subarray(2), path);
    offset += 30 + path.length + packed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4); end.writeUInt16LE(entries.length, 6);
  end.writeUInt32LE(central.length, 8); end.writeUInt32LE(offset, 12);
  return Buffer.concat([...files, central, Buffer.from('PK\x05\x06', 'latin1'), end]);
}
