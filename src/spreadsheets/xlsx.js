import { crc32, inflateRawSync } from "node:zlib";
import { invalid } from "../work/shared.js";

const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const officeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRel = "http://schemas.openxmlformats.org/package/2006/relationships";
const expandedLimit = 8 * 1024 * 1024;
const xml = (value) => String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
  .replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]);
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function zip(entries) {
  const contents = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  for (const [path, value] of Object.entries(entries)) {
    const name = Buffer.from(path);
    const data = Buffer.from(value);
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(33, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    directorySize += entry.length + name.length;
    directory.push(entry, name);
    contents.push(header, name, data);
    offset += header.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, ...directory, end]);
}

export function writeWorkbook(rows) {
  const cells = rows.map((row, index) => {
    const rowId = index + 1;
    const items = row.map((value, column) => {
      if (value == null || value === "") return "";
      const cell = String.fromCharCode(65 + column) + rowId;
      if (typeof value === "number" && Number.isFinite(value)) return `<c r="${cell}"><v>${value}</v></c>`;
      return `<c r="${cell}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
    }).join("");
    return `<row r="${rowId}">${items}</row>`;
  }).join("");
  const types = "http://schemas.openxmlformats.org/package/2006/content-types";
  const content = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  return zip({
    "[Content_Types].xml": `${declaration}<Types xmlns="${types}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${content}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${content}.worksheet+xml"/></Types>`,
    "_rels/.rels": `${declaration}<Relationships xmlns="${packageRel}"><Relationship Id="rId1" Type="${officeRel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `${declaration}<workbook xmlns="${sheetNs}" xmlns:r="${officeRel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `${declaration}<Relationships xmlns="${packageRel}"><Relationship Id="rId1" Type="${officeRel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `${declaration}<worksheet xmlns="${sheetNs}"><cols><col min="1" max="2" width="18" customWidth="1"/><col min="3" max="3" width="45" customWidth="1"/><col min="4" max="4" width="15" customWidth="1"/><col min="5" max="5" width="48" customWidth="1"/></cols><sheetData>${cells}</sheetData></worksheet>`,
  });
}

function unpack(buffer) {
  const bad = () => { throw invalid("The XLSX archive is malformed or exceeds its limits"); };
  if (buffer.length < 22 || buffer.readUInt32LE() !== 0x04034b50) return bad();
  let footer = buffer.length - 22;
  while (footer >= Math.max(0, buffer.length - 65_557)) {
    if (buffer.readUInt32LE(footer) === 0x06054b50 && footer + 22 + buffer.readUInt16LE(footer + 20) === buffer.length) break;
    footer--;
  }
  if (footer < Math.max(0, buffer.length - 65_557)) return bad();
  const count = buffer.readUInt16LE(footer + 10);
  const directoryStart = buffer.readUInt32LE(footer + 16);
  if (!count || count > 128 || buffer.readUInt32LE(footer + 4) || buffer.readUInt16LE(footer + 8) !== count
    || directoryStart + buffer.readUInt32LE(footer + 12) !== footer) return bad();

  const contents = new Map();
  let expanded = 0;
  let cursor = directoryStart;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > footer || buffer.readUInt32LE(cursor) !== 0x02014b50) return bad();
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const length = buffer.readUInt32LE(cursor + 24);
    const nameSize = buffer.readUInt16LE(cursor + 28);
    const extra = buffer.readUInt16LE(cursor + 30);
    const comment = buffer.readUInt16LE(cursor + 32);
    const offset = buffer.readUInt32LE(cursor + 42);
    const path = buffer.toString("utf8", cursor + 46, cursor + 46 + nameSize);
    cursor += 46 + nameSize + extra + comment;
    expanded += length;
    if (cursor > footer || expanded > expandedLimit || flags & 0x2041 || ![0, 8].includes(method)
      || offset + 30 > directoryStart || buffer.readUInt32LE(offset) !== 0x04034b50
      || contents.has(path) || !/^[\w./\[\]-]{1,255}$/.test(path) || path.startsWith("/") || path.includes("..")
      || /vbaProject|activeX|externalLinks/i.test(path)) return bad();

    const localNameSize = buffer.readUInt16LE(offset + 26);
    const start = offset + 30 + localNameSize + buffer.readUInt16LE(offset + 28);
    if (buffer.toString("utf8", offset + 30, offset + 30 + localNameSize) !== path
      || start + compressed > directoryStart) return bad();
    const bytes = buffer.subarray(start, start + compressed);
    let data;
    try { data = method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: Math.max(1, length) }); }
    catch { return bad(); }
    if (data.length !== length || crc32(data) !== crc) return bad();
    contents.set(path, data);
  }
  if (cursor !== footer) return bad();
  return contents;
}

function decode(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (whole, entity) => {
    const predefined = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
    if (entity[0] !== "#") return predefined[entity] ?? whole;
    const number = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : "";
  });
}

function attributes(value) {
  return Object.fromEntries([...value.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
    .map(([, key, first, second]) => [key, decode(first ?? second)]));
}

function textContent(contents) {
  return [...contents.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(([, value]) => decode(value)).join("");
}

function readXml(files, path, optional = false) {
  const data = files.get(path);
  if (!data && optional) return "";
  if (!data) throw invalid("The XLSX workbook is missing a required part");
  const value = new TextDecoder("utf-8", { fatal: true }).decode(data);
  if (/<!DOCTYPE|<!ENTITY|macroEnabled|vbaProject/i.test(value)) throw invalid("Unsupported workbook XML");
  return value;
}

export function readWorkbook(buffer, requestedSheet) {
  const files = unpack(buffer);
  readXml(files, "[Content_Types].xml");
  const workbook = readXml(files, "xl/workbook.xml");
  const relationships = [...readXml(files, "xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b([^>]+)>/g)]
    .map(([, attrs]) => attributes(attrs));
  const sheets = [...workbook.matchAll(/<sheet\b([^>]+)>/g)].map(([, attrs]) => attributes(attrs));
  const sheet = requestedSheet ? sheets.find(({ name }) => name === requestedSheet) : sheets[0];
  const relationship = relationships.find(({ Id, Type }) => Id === sheet?.["r:id"] && Type?.endsWith("/worksheet"));
  if (!relationship || relationship.TargetMode === "External" || !relationship.Target) throw invalid("Worksheet could not be located");
  const path = relationship.Target.startsWith("/") ? relationship.Target.slice(1) : `xl/${relationship.Target}`;
  if (!/^xl\/worksheets\/[\w.-]+\.xml$/.test(path)) throw invalid("Unsupported worksheet path");
  const strings = [...readXml(files, "xl/sharedStrings.xml", true).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)]
    .map(([, contents]) => textContent(contents));
  const date1904 = /<workbookPr\b[^>]*\bdate1904=["'](?:1|true)["']/.test(workbook);
  const cells = new Map();
  for (const [, props, contents = ""] of readXml(files, path).matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    if (cells.size >= 4000) throw invalid("The worksheet contains too many cells");
    const { r, t } = attributes(props);
    if (!r || !/^[A-Z]{1,3}[1-9]\d{0,3}$/.test(r)) throw invalid("Invalid worksheet cell reference");
    const value = contents.match(/<v\b[^>]*>([^<]*)<\/v>/)?.[1];
    const raw = value == null ? null : decode(value);
    const cached = t === "s" ? strings[Number(raw)] ?? null
      : t === "inlineStr" ? textContent(contents)
      : t === "e" ? null
      : !t || t === "n" ? raw === null || raw === "" ? null : Number(raw)
      : raw;
    if (typeof cached === "number" && !Number.isFinite(cached)) throw invalid("Invalid worksheet number");
    if (typeof cached === "string" && cached.length > 20_000) throw invalid("A worksheet cell exceeds the length limit");
    if (cells.has(r)) throw invalid("Duplicate worksheet cell");
    cells.set(r, { value: cached, formula: /<f(?:\s[^>]*)?(?:>|\/>)/.test(contents), error: t === "e" });
  }
  return { cells, sheet: sheet.name, date1904 };
}
