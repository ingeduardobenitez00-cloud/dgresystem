/**
 * @fileOverview Migrador Streaming Ultra-Rápido (100 Bloques) de Base de Datos de Difuntos del REC.
 *
 * Soporta CSV en streaming línea por línea (ideal para 500k - 10M+ filas con mínimo uso de RAM)
 * con detección automática de delimitador (`;` de Excel en español, `,` o tabulador),
 * y también `.xlsx` / `.xls` en modo compacto.
 *
 * Uso en PowerShell:
 *   npm run import:difuntos
 *   npm run import:difuntos -- archivo.csv
 */

import * as XLSX from 'xlsx';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import 'dotenv/config';

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || 'ffeb1d04d4872bb543ced40df952b692';
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '4031d284cdb251fd98ee4c60f49346b3';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '0af5f8f3d1ed9bc360e3ec04cfc1cf52d94a7ce0e2c41444e5ed4ab929b609c7';
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'librosrecversion1';
const R2_PREFIX = 'difuntos-rec';

const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

export interface DifuntoCompactRecord {
  n?: string;
  f?: string;
  o?: string;
  t?: string;
  fo?: string;
  a?: string;
  y?: string;
}

function normalizeHeader(h: string): string {
  return String(h || '')
    .replace(/^\uFEFF/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeCedula(raw: any): string {
  if (raw === null || raw === undefined) return '';
  let s = String(raw).trim();
  if (/^\d+\.0+$/.test(s)) {
    s = s.split('.')[0];
  }
  s = s.replace(/[\.\s,-]+/g, '').toUpperCase();
  if (/^\d+$/.test(s)) {
    s = s.replace(/^0+(?=\d)/, '');
  }
  return s;
}

function getChunkId(cedula: string): string {
  const digits = cedula.replace(/\D/g, '');
  if (!digits) return '00';
  return digits.padStart(2, '0').slice(0, 2);
}

function formatCellDate(val: any): string {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'number' && val > 10000 && val < 90000) {
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${String(parsed.d).padStart(2, '0')}/${String(parsed.m).padStart(2, '0')}/${parsed.y}`;
    }
  }
  return String(val).trim();
}

function findColumnIndex(headers: string[], candidates: string[]): number {
  const normHeaders = headers.map((h) => normalizeHeader(h));
  for (const cand of candidates) {
    const idx = normHeaders.indexOf(cand);
    if (idx !== -1) return idx;
  }
  for (const cand of candidates) {
    const idx = normHeaders.findIndex((h) => h.includes(cand));
    if (idx !== -1) return idx;
  }
  return -1;
}

function detectCsvDelimiter(headerLine: string): string {
  const clean = headerLine.replace(/^\uFEFF/, '');
  const semi = (clean.match(/;/g) || []).length;
  const comma = (clean.match(/,/g) || []).length;
  const tab = (clean.match(/\t/g) || []).length;
  if (tab >= semi && tab >= comma && tab > 0) return '\t';
  if (semi >= comma && semi > 0) return ';';
  return ',';
}

function parseCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        result.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
  }
  result.push(cur.trim());
  return result;
}

function detectColumnIndices(headers: string[]) {
  const idxCedula = findColumnIndex(headers, [
    'CEDULA',
    'NRO_CEDULA',
    'NUMERO_CEDULA',
    'NUMERO_CED',
    'NRO_DOC',
    'NUMERO_DOC',
    'NRO_DOCUMENTO',
    'DOCUMENTO',
    'CEDULA_IDENTIDAD',
    'CI',
    'N_CI',
    'DOC',
    'IDENTIDAD',
  ]);
  const idxNombreCompleto = findColumnIndex(headers, [
    'NOMBRE_COMPLETO',
    'NOMBRES_APELLIDOS',
    'APELLIDO_NOMBRE',
    'APELLIDOS_NOMBRES',
    'DIFUNTO',
    'FALLECIDO',
    'DENOMINACION',
  ]);
  const idxNombre = findColumnIndex(headers, ['NOMBRES', 'NOMBRE', 'PRIMER_NOMBRE']);
  const idxApellido = findColumnIndex(headers, ['APELLIDOS', 'APELLIDO', 'PRIMER_APELLIDO']);
  const idxFechaFall = findColumnIndex(headers, [
    'FECHA_FALLECIMIENTO',
    'FECHA_DEFUNCION',
    'FECHA_DEF',
    'FEC_DEFUNCION',
    'FEC_FALLECIMIENTO',
    'FEC_DEF',
    'FECHA_FALL',
    'F_DEFUNCION',
    'FALLECIMIENTO',
    'DEFUNCION',
  ]);
  const idxOficina = findColumnIndex(headers, [
    'OFICINA',
    'REGISTRO_CIVIL',
    'OFICINA_REGISTRAL',
    'DISTRITO',
    'LOCALIDAD',
    'DEPARTAMENTO',
  ]);
  const idxTomo = findColumnIndex(headers, ['TOMO', 'NRO_TOMO']);
  const idxFolio = findColumnIndex(headers, ['FOLIO', 'NRO_FOLIO']);
  const idxActa = findColumnIndex(headers, ['ACTA', 'NRO_ACTA', 'NUMERO_ACTA']);
  const idxAnio = findColumnIndex(headers, ['ANIO', 'ANO', 'AÑO', 'ANIO_DEFUNCION', 'ANIO_ACTA']);

  return {
    idxCedula,
    idxNombreCompleto,
    idxNombre,
    idxApellido,
    idxFechaFall,
    idxOficina,
    idxTomo,
    idxFolio,
    idxActa,
    idxAnio,
  };
}

function findTargetFiles(cliArg?: string): string[] {
  const scriptsDir = path.join(process.cwd(), 'scripts');
  if (cliArg) {
    const directPath = path.isAbsolute(cliArg) ? cliArg : path.join(scriptsDir, cliArg);
    if (!fs.existsSync(directPath)) {
      throw new Error(`No se encontró el archivo especificado: ${directPath}`);
    }
    return [directPath];
  }

  const allFiles = fs.readdirSync(scriptsDir);

  // 1. Priorizar archivos .csv (streaming ultra-rápido y casi 0 RAM)
  const csvFiles = allFiles.filter((f) => {
    const lower = f.toLowerCase();
    return lower.endsWith('.csv') && !lower.startsWith('~$');
  });
  if (csvFiles.length > 0) {
    return csvFiles.map((f) => path.join(scriptsDir, f));
  }

  // 2. Si no hay CSV, usar archivos Excel .xlsx / .xls (ignorando cedula1..30.xlsx del padrón)
  const excelFiles = allFiles.filter((f) => {
    const lower = f.toLowerCase();
    if (lower.startsWith('~$')) return false;
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) return false;
    if (/^cedula\d+\.xlsx$/i.test(f)) return false;
    return true;
  });

  return excelFiles.map((f) => path.join(scriptsDir, f));
}

async function uploadToR2(key: string, body: string) {
  await s3.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      Body: Buffer.from(body, 'utf-8'),
      ContentType: 'application/json; charset=utf-8',
      CacheControl: 'public, max-age=3600',
    })
  );
}

function getCellValue(row: any[], idx: number): any {
  if (idx < 0 || !row || !row[idx]) return '';
  const cell = row[idx];
  return cell.v !== undefined ? cell.v : cell.w !== undefined ? cell.w : '';
}

async function processCsvFile(
  filePath: string,
  chunks: Record<string, Record<string, DifuntoCompactRecord>>,
  stats: { read: number; valid: number; dupes: number }
) {
  const fileName = path.basename(filePath);
  console.log(`\n⚡ Leyendo CSV en streaming: ${fileName} ...`);

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 }),
    crlfDelay: Infinity,
  });

  let delimiter = ';';
  let headers: string[] = [];
  let cols: ReturnType<typeof detectColumnIndices> | null = null;
  let lineNum = 0;

  for await (const rawLine of rl) {
    lineNum++;
    if (!rawLine || !rawLine.trim()) continue;

    if (!cols) {
      const cleanFirst = rawLine.replace(/^\uFEFF/, '');
      delimiter = detectCsvDelimiter(cleanFirst);
      headers = parseCsvLine(cleanFirst, delimiter);
      cols = detectColumnIndices(headers);

      console.log(`   📄 Delimitador detectado: "${delimiter === '\t' ? 'TAB' : delimiter}" | Columnas: [${headers.filter(Boolean).join(', ')}]`);

      if (cols.idxCedula === -1) {
        console.error(`   ❌ No se detectó columna de cédula en ${fileName}.`);
        rl.close();
        return;
      }

      console.log(
        `   🔎 Mapeo -> Cédula: [${headers[cols.idxCedula]}] | Nombre: [${
          cols.idxNombreCompleto !== -1
            ? headers[cols.idxNombreCompleto]
            : `${cols.idxNombre !== -1 ? headers[cols.idxNombre] : '-'} + ${cols.idxApellido !== -1 ? headers[cols.idxApellido] : '-'}`
        }] | Fecha Def.: [${cols.idxFechaFall !== -1 ? headers[cols.idxFechaFall] : '-'}] | Oficina: [${cols.idxOficina !== -1 ? headers[cols.idxOficina] : '-'}]`
      );
      continue;
    }

    stats.read++;
    const values = parseCsvLine(rawLine, delimiter);
    const ci = normalizeCedula(values[cols.idxCedula]);
    if (!ci || ci.length < 3) continue;

    const chunkId = getChunkId(ci);
    if (chunks[chunkId][ci]) {
      stats.dupes++;
      continue;
    }

    let nombre = '';
    if (cols.idxNombreCompleto !== -1) {
      nombre = (values[cols.idxNombreCompleto] || '').trim().toUpperCase();
    } else {
      const nom = cols.idxNombre !== -1 ? (values[cols.idxNombre] || '').trim() : '';
      const ape = cols.idxApellido !== -1 ? (values[cols.idxApellido] || '').trim() : '';
      nombre = `${nom} ${ape}`.trim().toUpperCase();
    }

    const rec: DifuntoCompactRecord = {};
    if (nombre) rec.n = nombre;
    if (cols.idxFechaFall !== -1 && values[cols.idxFechaFall]) rec.f = values[cols.idxFechaFall].trim();
    if (cols.idxOficina !== -1 && values[cols.idxOficina]) rec.o = values[cols.idxOficina].trim().toUpperCase();
    if (cols.idxTomo !== -1 && values[cols.idxTomo]) rec.t = values[cols.idxTomo].trim().toUpperCase();
    if (cols.idxFolio !== -1 && values[cols.idxFolio]) rec.fo = values[cols.idxFolio].trim().toUpperCase();
    if (cols.idxActa !== -1 && values[cols.idxActa]) rec.a = values[cols.idxActa].trim().toUpperCase();
    if (cols.idxAnio !== -1 && values[cols.idxAnio]) rec.y = values[cols.idxAnio].trim();

    chunks[chunkId][ci] = rec;
    stats.valid++;

    if (stats.read % 100000 === 0) {
      process.stdout.write(`\r   ⚡ Procesadas ${stats.read.toLocaleString()} filas (${stats.valid.toLocaleString()} cédulas únicas)...`);
    }
  }

  console.log(`\n   ✅ CSV "${fileName}" finalizado (${stats.read.toLocaleString()} filas leídas).`);
}

function processExcelFile(
  filePath: string,
  chunks: Record<string, Record<string, DifuntoCompactRecord>>,
  stats: { read: number; valid: number; dupes: number }
) {
  const fileName = path.basename(filePath);
  console.log(`\n📖 Leyendo Excel ${fileName} en modo compacto...`);

  const workbook = XLSX.readFile(filePath, {
    dense: true,
    cellFormula: false,
    cellHTML: false,
    cellNF: false,
    cellStyles: false,
    cellText: false,
  });

  for (const sheetName of workbook.SheetNames) {
    const sheet: any = workbook.Sheets[sheetName];
    const denseRows: any[][] = sheet?.['!data'];
    if (!Array.isArray(denseRows) || denseRows.length < 2) {
      delete workbook.Sheets[sheetName];
      continue;
    }

    let headerRowIdx = 0;
    while (headerRowIdx < Math.min(10, denseRows.length) && (!denseRows[headerRowIdx] || denseRows[headerRowIdx].length === 0)) {
      headerRowIdx++;
    }

    const headerRow = denseRows[headerRowIdx] || [];
    const headers = headerRow.map((c: any) => (c && c.v !== undefined ? String(c.v).trim() : ''));
    const cols = detectColumnIndices(headers);

    if (cols.idxCedula === -1) {
      console.warn(`   ⚠️ No se detectó columna de cédula en la hoja "${sheetName}".`);
      delete workbook.Sheets[sheetName];
      continue;
    }

    for (let r = headerRowIdx + 1; r < denseRows.length; r++) {
      const row = denseRows[r];
      if (!row) continue;
      stats.read++;

      const ci = normalizeCedula(getCellValue(row, cols.idxCedula));
      if (!ci || ci.length < 3) continue;

      const chunkId = getChunkId(ci);
      if (chunks[chunkId][ci]) {
        stats.dupes++;
        continue;
      }

      let nombre = '';
      if (cols.idxNombreCompleto !== -1) {
        nombre = String(getCellValue(row, cols.idxNombreCompleto) || '').trim().toUpperCase();
      } else {
        const nom = cols.idxNombre !== -1 ? String(getCellValue(row, cols.idxNombre) || '').trim() : '';
        const ape = cols.idxApellido !== -1 ? String(getCellValue(row, cols.idxApellido) || '').trim() : '';
        nombre = `${nom} ${ape}`.trim().toUpperCase();
      }

      const rec: DifuntoCompactRecord = {};
      if (nombre) rec.n = nombre;
      if (cols.idxFechaFall !== -1) {
        const fv = formatCellDate(getCellValue(row, cols.idxFechaFall));
        if (fv) rec.f = fv;
      }
      if (cols.idxOficina !== -1) {
        const ov = String(getCellValue(row, cols.idxOficina) || '').trim().toUpperCase();
        if (ov) rec.o = ov;
      }
      if (cols.idxTomo !== -1) {
        const tv = String(getCellValue(row, cols.idxTomo) || '').trim().toUpperCase();
        if (tv) rec.t = tv;
      }
      if (cols.idxFolio !== -1) {
        const fov = String(getCellValue(row, cols.idxFolio) || '').trim().toUpperCase();
        if (fov) rec.fo = fov;
      }
      if (cols.idxActa !== -1) {
        const av = String(getCellValue(row, cols.idxActa) || '').trim().toUpperCase();
        if (av) rec.a = av;
      }
      if (cols.idxAnio !== -1) {
        const yv = String(getCellValue(row, cols.idxAnio) || '').trim();
        if (yv) rec.y = yv;
      }

      chunks[chunkId][ci] = rec;
      stats.valid++;
      denseRows[r] = null as any;
    }

    delete workbook.Sheets[sheetName];
  }
}

async function main() {
  console.log('\n==============================================================');
  console.log('   MIGRADOR BASE DIFUNTOS REC -> CLOUDFLARE R2 (STREAMING CSV)');
  console.log('==============================================================\n');

  const cliArg = process.argv[2];
  const files = findTargetFiles(cliArg);

  if (files.length === 0) {
    console.error('❌ No se encontró ningún archivo .csv o .xlsx de difuntos en C:\\dgre\\scripts\\');
    process.exit(1);
  }

  console.log('📂 Archivo(s) a procesar:');
  files.forEach((f) => {
    const sizeMB = (fs.statSync(f).size / (1024 * 1024)).toFixed(1);
    console.log(`   - ${path.basename(f)} (${sizeMB} MB)`);
  });

  const chunks: Record<string, Record<string, DifuntoCompactRecord>> = {};
  for (let i = 0; i < 100; i++) {
    chunks[String(i).padStart(2, '0')] = {};
  }

  const stats = { read: 0, valid: 0, dupes: 0 };

  for (const filePath of files) {
    if (filePath.toLowerCase().endsWith('.csv')) {
      await processCsvFile(filePath, chunks, stats);
    } else {
      processExcelFile(filePath, chunks, stats);
    }
  }

  console.log('\n==============================================================');
  console.log(`📊 Filas leídas:           ${stats.read.toLocaleString()}`);
  console.log(`✅ Cédulas únicas válidas: ${stats.valid.toLocaleString()}`);
  console.log(`♻️ Duplicadas omitidas:    ${stats.dupes.toLocaleString()}`);
  console.log('==============================================================\n');

  if (stats.valid === 0) {
    console.error('❌ No se encontraron cédulas válidas para migrar.');
    process.exit(1);
  }

  const outDir = path.join(process.cwd(), 'scripts', 'difuntos-chunks');
  fs.mkdirSync(outDir, { recursive: true });

  console.log('☁️ Subiendo los 100 bloques compactos a Cloudflare R2...');
  const chunkIds = Object.keys(chunks).sort();
  let uploadedBytes = 0;

  const CONCURRENCY = 10;
  for (let i = 0; i < chunkIds.length; i += CONCURRENCY) {
    const batch = chunkIds.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (chunkId) => {
        const records = chunks[chunkId];
        const count = Object.keys(records).length;
        const payload = JSON.stringify({ chunkId, count, records });
        uploadedBytes += Buffer.byteLength(payload, 'utf-8');

        fs.writeFileSync(path.join(outDir, `chunk_${chunkId}.json`), payload, 'utf-8');
        await uploadToR2(`${R2_PREFIX}/chunk_${chunkId}.json`, payload);
        delete chunks[chunkId];
      })
    );
    const done = Math.min(i + CONCURRENCY, chunkIds.length);
    process.stdout.write(`\r🚀 Subidos ${done} / ${chunkIds.length} bloques (${Math.round((done / chunkIds.length) * 100)}%)`);
  }

  const manifest = {
    version: new Date().toISOString(),
    sourceFiles: files.map((f) => path.basename(f)),
    totalRecords: stats.valid,
    chunkCount: chunkIds.length,
    totalSizeMB: Number((uploadedBytes / (1024 * 1024)).toFixed(2)),
    chunks: chunkIds,
  };

  const manifestJson = JSON.stringify(manifest, null, 2);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestJson, 'utf-8');
  await uploadToR2(`${R2_PREFIX}/manifest.json`, manifestJson);

  console.log(`\n\n✅ MIGRACIÓN COMPLETADA CON ÉXITO`);
  console.log(`   - Total registros de difuntos REC: ${stats.valid.toLocaleString()}`);
  console.log(`   - Peso total en Cloudflare R2:     ${manifest.totalSizeMB} MB (100 bloques)`);
  console.log(`   - Listo para consulta en Web y descarga OFFLINE en la APK.\n`);
}

main().catch((err) => {
  console.error('\n❌ ERROR EN MIGRACIÓN:', err?.message || err);
  process.exit(1);
});
