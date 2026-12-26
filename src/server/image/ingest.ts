import { createHash } from "node:crypto";
import { transformExif } from "@uwx/exif-be-gone-web";
import { MAX_IMAGE_BYTES } from "../../shared/contract/image";
import { InvalidImageError } from "./errors";

type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface IngestedImage {
	hash: string;
	bytes: Buffer;
	mediaType: ImageMediaType;
	width: number;
	height: number;
}

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
	signature.every((byte, index) => bytes[offset + index] === byte);

const sniff = (bytes: Uint8Array): ImageMediaType | undefined => {
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
	if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
	if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
	return undefined;
};

type ImageHeader = { width: number; height: number; orientation?: number };

const exifOrientation = (app1: DataView) => {
	if (app1.byteLength < 32 || app1.getUint32(0) !== 0x45786966 || app1.getUint16(4) !== 0) return 1;
	const little = app1.getUint32(6) === 0x49492a00;
	if (!little && app1.getUint32(6) !== 0x4d4d002a) return 1;
	const directory = 6 + app1.getUint32(10, little);
	if (directory < 14 || directory + 2 > app1.byteLength) return 1;
	const end = directory + 2 + app1.getUint16(directory, little) * 12;
	if (end + 4 > app1.byteLength) return 1;
	for (let entry = directory + 2; entry < end; entry += 12) {
		if (app1.getUint16(entry, little) !== 0x0112) continue;
		if (app1.getUint16(entry + 2, little) !== 3 || app1.getUint32(entry + 4, little) !== 1) return 1;
		const orientation = app1.getUint16(entry + 8, little);
		return orientation >= 2 && orientation <= 8 ? orientation : 1;
	}
	return 1;
};

const orientJpeg = (stripped: Uint8Array, orientation: number) => {
	const orientationOnlyApp1 = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010000000000000000", "hex");
	orientationOnlyApp1.writeUInt16BE(orientation, 28);
	return Buffer.concat([stripped.subarray(0, 2), orientationOnlyApp1, stripped.subarray(2)]);
};

const jpegHeader = (view: DataView): ImageHeader | undefined => {
	let offset = 2;
	let orientation = 1;
	let frame: number | undefined;
	while (offset + 9 <= view.byteLength) {
		if (view.getUint8(offset) !== 0xff) return undefined;
		const marker = view.getUint8(offset + 1);
		if (marker === 0xda || marker === 0xd9) break;
		if (marker === 0xff) {
			offset += 1;
			continue;
		}
		const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
		if (isFrameHeader) frame ??= offset;
		const next = offset + 2 + view.getUint16(offset + 2);
		if (marker === 0xe1 && next >= offset + 4 && next <= view.byteLength && orientation === 1) {
			orientation = exifOrientation(new DataView(view.buffer, view.byteOffset + offset + 4, next - offset - 4));
		}
		offset = next;
	}
	return frame === undefined ? undefined : { height: view.getUint16(frame + 5), width: view.getUint16(frame + 7), orientation };
};

const webpSize = (view: DataView): ImageHeader | undefined => {
	if (view.byteLength < 30) return undefined;
	const chunk = String.fromCharCode(view.getUint8(12), view.getUint8(13), view.getUint8(14), view.getUint8(15));
	if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
	if (chunk === "VP8L") {
		const bits = view.getUint32(21, true);
		return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
	}
	if (chunk === "VP8X") {
		const read24 = (offset: number) => view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getUint8(offset + 2) << 16);
		return { width: read24(24) + 1, height: read24(27) + 1 };
	}
	return undefined;
};

const readHeader = (bytes: Uint8Array, mediaType: ImageMediaType): ImageHeader | undefined => {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (mediaType === "image/png") return view.byteLength < 24 ? undefined : { width: view.getUint32(16), height: view.getUint32(20) };
	if (mediaType === "image/gif")
		return view.byteLength < 10 ? undefined : { width: view.getUint16(6, true), height: view.getUint16(8, true) };
	return mediaType === "image/jpeg" ? jpegHeader(view) : webpSize(view);
};

export const ingestImage = async (original: Uint8Array): Promise<IngestedImage> => {
	if (original.byteLength > MAX_IMAGE_BYTES) {
		throw new InvalidImageError("Images may be at most 20 MB.");
	}
	const mediaType = sniff(original);
	if (mediaType === undefined) {
		throw new InvalidImageError("Only PNG, JPEG, WebP, and GIF images are accepted.");
	}
	const stripped = await transformExif(original).catch(() => {
		throw new InvalidImageError("The image could not be read.");
	});
	const header = readHeader(mediaType === "image/jpeg" ? original : stripped, mediaType);
	if (header === undefined || header.width < 1 || header.height < 1) {
		throw new InvalidImageError("The image dimensions could not be read.");
	}
	const { width, height, orientation = 1 } = header;
	const size = orientation >= 5 ? { width: height, height: width } : { width, height };
	const bytes = orientation === 1 ? Buffer.from(stripped) : orientJpeg(stripped, orientation);
	if (mediaType === "image/webp" && bytes.length < original.byteLength) {
		bytes.writeUInt32LE(bytes.length - 8, 4);
		const exifAndXmp = 0x08 | 0x04;
		if (bytes.toString("ascii", 12, 16) === "VP8X") bytes[20] = bytes[20]! & ~exifAndXmp;
	}
	return { hash: createHash("sha256").update(bytes).digest("hex"), bytes, mediaType, ...size };
};
