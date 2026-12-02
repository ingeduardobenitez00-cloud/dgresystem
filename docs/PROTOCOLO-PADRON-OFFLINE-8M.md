# Protocolo Técnico: Padrón Electoral Offline (8 Millones de Registros) para APK DD-DGRE-REC

> **Estado:** Guardado y listo para implementación cuando el usuario lo solicite.
> **Objetivo:** Permitir la consulta 100% sin internet por Número de Cédula de Identidad sobre los ~8.000.000 de registros del Padrón en la APK Android (`DD-DGRE-REC`), sin saturar la memoria del teléfono y con costo $0 de lecturas en Firestore.

---

## 1. Arquitectura de Particionado en 100 Bloques (Sharding `00` – `99`)

1. **Clave de partición:** Los primeros 2 dígitos del número de cédula limpio (solo números):
   - Ejemplo: Cédula `3.456.789` → Prefijo **`34`** → Archivo `padron_chunk_34.json` (o `.txt` compacto).
   - Cédulas de 1 dígito se normalizan con cero a la izquierda (`01` a `09`).
2. **Formato ultracompacto por línea / objeto:**
   - Campos esenciales para Actas de Defunción:
     `cedula | nombre | apellido | sexo | fecha_naci | nacional | direccion`
   - Tamaño promedio por registro: ~65 bytes en texto plano (~20 bytes comprimido).
   - Tamaño por bloque (~80.000 registros por bloque): **~1,5 MB a 1,8 MB**.
   - Tamaño total de los 100 bloques (8.000.000 de registros): **~150 MB – 180 MB**.

---

## 2. Alojamiento en Cloudflare R2 (Costo $0 de lecturas)

- **Ruta en el Bucket (`librosrecversion1`):**
  - `padron-offline/manifest.json` (versión, fecha de compilación, total de registros y lista de los 100 bloques).
  - `padron-offline/chunk_00.json` hasta `padron-offline/chunk_99.json`.
- **Endpoint / URL Pública R2:**
  - `https://pub-5c6e9cb061f444b6906be0071ea6e8c8.r2.dev/padron-offline/chunk_XX.json`

---

## 3. Almacenamiento y Búsqueda en la APK (`IndexedDB: DGREC_MINI_DB_V2`)

1. **Object Store en IndexedDB:** `local_padron_chunks` (`keyPath: "chunkId"`, donde `chunkId` va de `"00"` a `"99"`).
   - En lugar de insertar 8.000.000 de registros sueltos (lo cual bloquearía el WebView de Android), se guardan **únicamente 100 registros de bloque** en IndexedDB.
   - Tiempo total de guardado en el celular: **15 a 30 segundos** con conexión Wi-Fi.
2. **Flujo del botón `📥 DESCARGAR PADRÓN COMPLETO OFFLINE (8M)` en la APK:**
   - Descarga los bloques `00` al `99` en lotes paralelos de 5 en 5 mostrando barra de progreso (`0%` a `100%`).
   - Guarda cada bloque en `local_padron_chunks` dentro de IndexedDB.
3. **Flujo del botón `🔍 Buscar CI` en Actas de Defunción (100% Sin Internet):**
   - Paso 1: Revisa en `local_padron` (caché individual).
   - Paso 2: Toma los primeros 2 dígitos de la cédula (`chunkId = cedula.padStart(2, '0').slice(0, 2)`), carga ese único bloque desde `local_padron_chunks` en ~15 ms y extrae los datos del ciudadano (`nombre`, `apellido`, `sexo`, `fecha_naci`, `nacional`, `direccion`).
   - Paso 3: Si el operador aún no descargó el padrón completo pero tiene internet, descarga únicamente ese bloque (`chunk_XX.json`) desde Cloudflare R2, lo guarda en el celular para futuras consultas offline y autocompleta el acta.

---

## 4. Script Generador (`scripts/build-padron-offline.ts`)

Cuando se active la implementación:
1. Lee todos los archivos `scripts/cedula1.xlsx` ... `scripts/cedula30.xlsx` (o exporta desde la fuente local).
2. Genera los 100 bloques en `scripts/padron-chunks/chunk_00.json` ... `chunk_99.json`.
3. Los sube automáticamente al bucket `librosrecversion1` en Cloudflare R2 usando las credenciales S3 ya configuradas en el proyecto.

