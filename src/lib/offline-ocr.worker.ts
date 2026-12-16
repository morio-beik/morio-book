import initWasm, { LiteParse, OcriaNano } from "@llamaindex/liteparse-wasm";
import wasmUrl from "@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm?url";
import type { OfflineOcrItem, OfflineOcrResult } from "./offline-ocr";

const OCR_FONT_SIZE_RATIO = 0.8;
const OCR_TOP_OFFSET_PX = 0;

let modelPromise: Promise<OcriaNano> | null = null;
let wasmPromise: Promise<unknown> | null = null;

async function getOcrModel() {
  wasmPromise ??= initWasm({ module_or_path: wasmUrl });
  await wasmPromise;
  modelPromise ??= OcriaNano.fromUrl({
    baseUrl: "/ocria-nano",
    scripts: ["latin", "rtl"],
    layout: false,
    verify: false,
  }).catch((error: unknown) => {
    modelPromise = null;
    throw error;
  });
  return modelPromise;
}

async function recognizePageImage(imageBytes: ArrayBuffer, pageWidth: number, pageHeight: number): Promise<OfflineOcrResult> {
  const model = await getOcrModel();
  const parser = LiteParse.withOcriaNano({
    ocrEnabled: true,
    ocrLanguage: "eng",
    outputFormat: "json",
    extractBlocks: false,
    quiet: true,
    dpi: 150,
  }, model);
  try {
    const result = await parser.parse(new Uint8Array(imageBytes));
    const parsedPage = result.pages[0];
    if (!parsedPage) return { text: "", items: [] };

    const scaleX = pageWidth / Math.max(parsedPage.width, 1);
    const scaleY = pageHeight / Math.max(parsedPage.height, 1);
    const lines = parsedPage.textItems.map((item) => {
      const detectedFontSize = (item.fontSize ?? item.height ?? 12) * scaleY;
      return {
        text: item.text.replace(/\s+/g, " ").trim(),
        left: item.x * scaleX,
        top: item.y * scaleY + OCR_TOP_OFFSET_PX,
        width: item.width * scaleX,
        height: item.height * scaleY,
        fontSize: Math.max(detectedFontSize * OCR_FONT_SIZE_RATIO, 5),
      };
    });
    const layoutBlocks = (parsedPage as typeof parsedPage & {
      blocks?: Array<Record<string, unknown>>;
    }).blocks ?? [];
    const groups: number[][] = [];
    const used = new Set<number>();

    for (const block of layoutBlocks) {
      if (block.kind === "figure" || block.kind === "rule") continue;
      const indices = block.textItemIndices ?? block.text_item_indices;
      if (!Array.isArray(indices)) continue;
      const group = indices.filter((index): index is number =>
        Number.isInteger(index) && index >= 0 && index < lines.length && Boolean(lines[index]?.text) && !used.has(index),
      );
      if (group.length) {
        group.forEach((index) => used.add(index));
        groups.push(group);
      }
    }
    lines.forEach((line, index) => {
      if (line.text && !used.has(index)) groups.push([index]);
    });

    const items: OfflineOcrItem[] = groups.map((indices) => {
      const rtl = indices.filter((index) => /[\u0600-\u06ff]/.test(lines[index].text)).length * 2 >= indices.length;
      const ordered = indices.map((index) => ({ ...lines[index], index })).sort((left, right) => {
        const verticalDifference = left.top - right.top;
        if (Math.abs(verticalDifference) > 0.5 * Math.min(left.height, right.height)) return verticalDifference;
        return rtl ? right.left - left.left : left.left - right.left;
      });
      let text = "";
      for (const line of ordered) {
        if (!text) text = line.text;
        else if (/[A-Za-z]-$/.test(text) && /^[a-z]/.test(line.text)) text = text.slice(0, -1) + line.text;
        else text += ` ${line.text}`;
      }
      const left = Math.min(...ordered.map((line) => line.left));
      const top = Math.min(...ordered.map((line) => line.top));
      const right = Math.max(...ordered.map((line) => line.left + line.width));
      const bottom = Math.max(...ordered.map((line) => line.top + line.height));
      return {
        text,
        left,
        top,
        width: right - left,
        height: bottom - top,
        fontSize: Math.max(5, Math.min(...ordered.map((line) => line.fontSize))),
        parts: ordered.map((line) => ({
          text: line.text,
          rect: { left: line.left, top: line.top, width: line.width, height: line.height },
          fontSize: line.fontSize,
        })),
      };
    });
    return { text: items.map((item) => item.text).join("\n\n"), items };
  } finally {
    parser.free();
  }
}

type OcrWorkerRequest = {
  id: number;
  imageBytes: ArrayBuffer;
  pageWidth: number;
  pageHeight: number;
};

type OcrWorkerResponse = {
  id: number;
  result?: OfflineOcrResult;
  error?: string;
};

const workerScope = globalThis as unknown as {
  addEventListener(type: "message", listener: (event: MessageEvent<OcrWorkerRequest>) => void): void;
  postMessage(message: OcrWorkerResponse): void;
};

workerScope.addEventListener("message", async (event) => {
  const { id, imageBytes, pageWidth, pageHeight } = event.data;
  try {
    const result = await recognizePageImage(imageBytes, pageWidth, pageHeight);
    workerScope.postMessage({ id, result });
  } catch (error) {
    workerScope.postMessage({
      id,
      error: error instanceof Error ? error.message : "Offline OCR could not read this page.",
    });
  }
});
