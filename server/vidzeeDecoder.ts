import { VIDZEE_WASM_BASE64 } from './vidzeeWasmB64.ts';

interface VidZeeWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  __new: (size: number, id: number) => number;
  __pin: (ptr: number) => number;
  __unpin: (ptr: number) => void;
  decrypt: (cipherPtr: number, hostPtr: number) => number;
}

let cachedExports: VidZeeWasmExports | null = null;
let initPromise: Promise<VidZeeWasmExports> | null = null;

async function getVidZeeWasmExports(): Promise<VidZeeWasmExports> {
  if (cachedExports) return cachedExports;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const wasmBytes = Buffer.from(VIDZEE_WASM_BASE64, 'base64');
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        abort: () => {
          throw new Error('VidZee WASM abort');
        },
      },
    });
    cachedExports = instance.exports as unknown as VidZeeWasmExports;
    return cachedExports;
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

export interface DecryptedVidZeeStream {
  language: string;
  url: string;
  headers: Record<string, string>;
}

export async function decryptVidZeeCiphertext(
  ciphertextB64: string,
  hostname = 'player.vidzee.wtf'
): Promise<DecryptedVidZeeStream | null> {
  if (!ciphertextB64 || typeof ciphertextB64 !== 'string') return null;
  try {
    const Q = await getVidZeeWasmExports();
    const raw = Buffer.from(ciphertextB64, 'base64');
    if (raw.length < 8) return null;

    const getView = () => new DataView(Q.memory.buffer);

    const dataPtr = Q.__pin(Q.__new(raw.length, 1)) >>> 0;
    const arrPtr = Q.__pin(Q.__new(12, 6)) >>> 0;
    let dv = getView();
    dv.setUint32(arrPtr, dataPtr, true);
    dv.setUint32(arrPtr + 4, dataPtr, true);
    dv.setUint32(arrPtr + 8, raw.length, true);
    new Uint8Array(Q.memory.buffer, dataPtr, raw.length).set(raw);
    Q.__unpin(dataPtr);

    const hostPtr = Q.__pin(Q.__new(hostname.length << 1, 2)) >>> 0;
    const u16 = new Uint16Array(Q.memory.buffer);
    for (let i = 0; i < hostname.length; i++) {
      u16[(hostPtr >>> 1) + i] = hostname.charCodeAt(i);
    }

    let outPtr = 0;
    try {
      outPtr = Q.decrypt(arrPtr, hostPtr) >>> 0;
    } finally {
      Q.__unpin(arrPtr);
      Q.__unpin(hostPtr);
    }
    if (!outPtr) return null;

    dv = getView();
    const outDataPtr = dv.getUint32(outPtr + 4, true);
    const outLen = dv.getUint32(outPtr + 8, true);
    const jsonBytes = Buffer.from(new Uint8Array(Q.memory.buffer, outDataPtr, outLen));
    const parsed = JSON.parse(jsonBytes.toString('utf8'));
    if (!parsed || typeof parsed.url !== 'string' || !parsed.url.startsWith('http')) {
      return null;
    }
    return {
      language: typeof parsed.language === 'string' ? parsed.language : 'Auto',
      url: parsed.url.trim(),
      headers:
        parsed.headers && typeof parsed.headers === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.headers)
                .filter(([, v]) => typeof v === 'string' && v.trim())
                .map(([k, v]) => [k, String(v)])
            )
          : {},
    };
  } catch {
    return null;
  }
}
