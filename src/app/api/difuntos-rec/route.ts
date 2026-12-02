import { NextRequest, NextResponse } from 'next/server';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

export const dynamic = 'force-dynamic';

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || 'ffeb1d04d4872bb543ced40df952b692';
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '4031d284cdb251fd98ee4c60f49346b3';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '0af5f8f3d1ed9bc360e3ec04cfc1cf52d94a7ce0e2c41444e5ed4ab929b609c7';
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'librosrecversion1';
const R2_PREFIX = 'difuntos-rec';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// Caché ligera en memoria del servidor (TTL 10 min) para consultas repetidas
const chunkCache = new Map<string, { expiresAt: number; payload: any }>();
const CACHE_TTL_MS = 10 * 60 * 1000;

function getS3Client() {
  return new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    },
  });
}

function normalizeCedula(raw: string): string {
  let s = String(raw || '').trim().replace(/[\.\s,-]+/g, '').toUpperCase();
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

async function fetchJsonFromR2(key: string): Promise<any | null> {
  const now = Date.now();
  const cached = chunkCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.payload;
  }

  const s3 = getS3Client();
  try {
    const res = await s3.send(
      new GetObjectCommand({
        Bucket: R2_BUCKET_NAME,
        Key: key,
      })
    );
    const text = await res.Body?.transformToString('utf-8');
    if (!text) return null;
    const parsed = JSON.parse(text);

    // Limitar tamaño de caché en memoria a 25 bloques para no sobrecargar RAM
    if (chunkCache.size >= 25) {
      const oldestKey = chunkCache.keys().next().value;
      if (oldestKey) chunkCache.delete(oldestKey);
    }
    chunkCache.set(key, { expiresAt: now + CACHE_TTL_MS, payload: parsed });
    return parsed;
  } catch (err: any) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const action = searchParams.get('action');
    const chunkParam = searchParams.get('chunk');
    const cedulaParam = searchParams.get('cedula');

    // 1. Obtener manifiesto de la base de datos de difuntos REC
    if (action === 'manifest') {
      const manifest = await fetchJsonFromR2(`${R2_PREFIX}/manifest.json`);
      if (!manifest) {
        return NextResponse.json(
          {
            ready: false,
            error: 'La base de datos de difuntos del REC aún no ha sido migrada. Ejecute npm run import:difuntos.',
          },
          { status: 404, headers: CORS_HEADERS }
        );
      }
      return NextResponse.json({ ready: true, ...manifest }, { headers: CORS_HEADERS });
    }

    // 2. Descargar un bloque completo ("00" .. "99") para modo OFFLINE en la APK
    if (chunkParam !== null) {
      const chunkId = chunkParam.replace(/\D/g, '').padStart(2, '0').slice(0, 2);
      const data = await fetchJsonFromR2(`${R2_PREFIX}/chunk_${chunkId}.json`);
      if (!data) {
        return NextResponse.json(
          { chunkId, count: 0, records: {} },
          { headers: CORS_HEADERS }
        );
      }
      return NextResponse.json(data, { headers: CORS_HEADERS });
    }

    // 3. Consulta individual por N° de Cédula (para sistema Web y fallback online de APK)
    if (cedulaParam !== null) {
      const cleanCi = normalizeCedula(cedulaParam);
      if (!cleanCi) {
        return NextResponse.json(
          { error: 'Debe ingresar un número de cédula válido.' },
          { status: 400, headers: CORS_HEADERS }
        );
      }

      const chunkId = getChunkId(cleanCi);
      const chunkData = await fetchJsonFromR2(`${R2_PREFIX}/chunk_${chunkId}.json`);

      if (!chunkData) {
        return NextResponse.json(
          {
            found: false,
            databaseReady: false,
            cedula: cleanCi,
            chunkId,
            message: 'La base de datos de difuntos REC aún no está migrada.',
          },
          { headers: CORS_HEADERS }
        );
      }

      const record = chunkData.records?.[cleanCi] || null;
      return NextResponse.json(
        {
          found: !!record,
          databaseReady: true,
          cedula: cleanCi,
          chunkId,
          record,
        },
        { headers: CORS_HEADERS }
      );
    }

    return NextResponse.json(
      { error: 'Parámetro requerido: ?cedula=..., ?chunk=00..99 o ?action=manifest' },
      { status: 400, headers: CORS_HEADERS }
    );
  } catch (err: any) {
    console.error('Error en /api/difuntos-rec:', err);
    return NextResponse.json(
      { error: err?.message || 'Error consultando base de datos de difuntos REC' },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}

