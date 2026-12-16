import initWasm, { LiteParse, OcriaNano } from "@llamaindex/liteparse-wasm";
import wasmUrl from "@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm?url";

// Tune the OCR overlay here: a font-size multiplier and a page-coordinate pixel offset.
export const OCR_FONT_SIZE_RATIO = 0.8;
export const OCR_TOP_OFFSET_PX = 0;

let modelPromise: Promise<OcriaNano> | null = null;
let wasmPromise: Promise<unknown> | null = null;

async function getOcrModel() {
  wasmPromise ??= initWasm({ module_or_path: wasmUrl });
  await wasmPromise;
  modelPromise ??= OcriaNano.fromUrl({
    baseUrl: "/ocria-nano",
    scripts: ["latin", "rtl"],
    layout: true,
    verify: false,
  }).catch((error: unknown) => {
    modelPromise = null;
    throw error;
  });
  return modelPromise;
}

export type OfflineOcrPart = {
  text: string;
  rect: { left: number; top: number; width: number; height: number };
  fontSize: number;
};

export type OfflineOcrItem = {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
  parts: OfflineOcrPart[];
};

export type OfflineOcrResult = {
  text: string;
  items: OfflineOcrItem[];
};

type OcrWorkerResponse = {
  id: number;
  result?: OfflineOcrResult;
  error?: string;
};

type PendingOcrRequest = {
  resolve: (result: OfflineOcrResult) => void;
  reject: (error: Error) => void;
};

let ocrWorker: Worker | null = null;
let nextOcrRequestId = 0;
const pendingOcrRequests = new Map<number, PendingOcrRequest>();

function rejectPendingOcrRequests(error: Error) {
  for (const request of pendingOcrRequests.values()) request.reject(error);
  pendingOcrRequests.clear();
}

function getOcrWorker() {
  if (ocrWorker) return ocrWorker;

  const worker = new Worker(new URL("./offline-ocr.worker.ts", import.meta.url), { type: "module" });
  worker.addEventListener("message", (event: MessageEvent<OcrWorkerResponse>) => {
    const request = pendingOcrRequests.get(event.data.id);
    if (!request) return;
    pendingOcrRequests.delete(event.data.id);
    if (event.data.error) request.reject(new Error(event.data.error));
    else if (event.data.result) request.resolve(event.data.result);
    else request.reject(new Error("Offline OCR returned an empty response."));
  });
  worker.addEventListener("error", (event) => {
    const error = new Error(event.message || "Offline OCR worker failed.");
    worker.terminate();
    if (ocrWorker === worker) ocrWorker = null;
    rejectPendingOcrRequests(error);
  });
  worker.addEventListener("messageerror", () => {
    const error = new Error("Offline OCR worker returned an unreadable response.");
    worker.terminate();
    if (ocrWorker === worker) ocrWorker = null;
    rejectPendingOcrRequests(error);
  });
  ocrWorker = worker;
  return worker;
}

function requestOcr(image: Blob, pageWidth: number, pageHeight: number) {
  const worker = getOcrWorker();
  const id = ++nextOcrRequestId;
  return new Promise<OfflineOcrResult>((resolve, reject) => {
    pendingOcrRequests.set(id, { resolve, reject });
    image.arrayBuffer().then((imageBytes) => {
      if (!pendingOcrRequests.has(id)) return;
      worker.postMessage({ id, imageBytes, pageWidth, pageHeight }, [imageBytes]);
    }).catch((error: unknown) => {
      pendingOcrRequests.delete(id);
      reject(error instanceof Error ? error : new Error("Offline OCR image could not be prepared."));
    });
  });
}

export type OfflineLayoutRegion = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export async function segmentPdfPage(source: string | ArrayBuffer, pageNumber: number, pageWidth: number, pageHeight: number) {
  const model = await getOcrModel();
  const parser = LiteParse.withOcriaNano({
    ocrEnabled: false,
    outputFormat: "json",
    extractBlocks: true,
    quiet: true,
  }, model);
  try {
    const pdfBytes = source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(await (await fetch(source)).arrayBuffer());
    const result = await parser.parse(pdfBytes);
    const parsedPage = result.pages[pageNumber - 1];
    if (!parsedPage) return [] as OfflineLayoutRegion[];

    const scaleX = pageWidth / Math.max(parsedPage.width, 1);
    const scaleY = pageHeight / Math.max(parsedPage.height, 1);
    const blocks = (parsedPage as typeof parsedPage & {
      blocks?: Array<{ kind?: unknown; bbox?: unknown; x?: unknown; y?: unknown; width?: unknown; height?: unknown }>;
    }).blocks ?? [];
    return blocks.flatMap((block) => {
      if (["figure", "image", "picture", "rule", "table"].includes(String(block.kind).toLowerCase())) return [];
      const bboxValue = block.bbox;
      const bboxArray = Array.isArray(bboxValue) ? bboxValue : null;
      const bounds = bboxValue && typeof bboxValue === "object" && !bboxArray
        ? bboxValue as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; left?: unknown; top?: unknown; w?: unknown; h?: unknown }
        : block as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; left?: unknown; top?: unknown; w?: unknown; h?: unknown };
      const x = Number(bboxArray?.[0] ?? bounds.x ?? bounds.left);
      const y = Number(bboxArray?.[1] ?? bounds.y ?? bounds.top);
      const width = Number(bboxArray?.[2] ?? bounds.width ?? bounds.w);
      const height = Number(bboxArray?.[3] ?? bounds.height ?? bounds.h);
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return [];
      return [{ left: x * scaleX, top: y * scaleY, width: width * scaleX, height: height * scaleY }];
    });
  } finally {
    parser.free();
  }
}

export function recognizePageImage(image: Blob, pageWidth: number, pageHeight: number) {
  return requestOcr(image, pageWidth, pageHeight);
}
