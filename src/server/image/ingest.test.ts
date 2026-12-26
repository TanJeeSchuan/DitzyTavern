import { describe, expect, test } from "bun:test";
import { transformExif } from "@uwx/exif-be-gone-web";
import { gifFixture, jpegFixture, phonePhoto, webpFixture } from "./image-fixtures";
import { ingestImage } from "./ingest";

const includes = (haystack: Uint8Array, needle: string) => Buffer.from(haystack).includes(Buffer.from(needle, "latin1"));

describe("Image ingest", () => {
	test("strips JPEG GPS EXIF while keeping every other byte", async () => {
		const image = await ingestImage(jpegFixture({ gps: true }));
		expect(includes(image.bytes, "GPS")).toBe(false);
		expect(Buffer.compare(image.bytes, jpegFixture())).toBe(0);
		expect(image).toMatchObject({ mediaType: "image/jpeg", width: 5, height: 4 });
	});

	test.each([2, 3, 4, 5, 6, 7, 8])("keeps JPEG orientation %i without keeping camera data or re-encoding", async (orientation) => {
		const gradient = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAAAAACWpiEsAAAALUlEQVR4nGNg4JFQMbDxCGHQMHHwiUgpqGEIiMkoaeiZsYShomXCnBVbDpwBAKWEDMHvq3ChAAAAAElFTkSuQmCC",
			"base64",
		);
		const jpeg = await new Bun.Image(gradient).jpeg().toBuffer();
		const littleEndian = orientation % 2 === 0;
		const photo = phonePhoto(jpeg, orientation, littleEndian);
		const image = await ingestImage(photo);
		expect([image.width, image.height]).toEqual(orientation >= 5 ? [4, 8] : [8, 4]);
		expect(await new Bun.Image(image.bytes).png().toBuffer()).toEqual(await new Bun.Image(photo).png().toBuffer());
		expect(image.bytes.includes("Private Camera")).toBe(false);
		expect(Buffer.from(await transformExif(image.bytes)).equals(jpeg)).toBe(true);
		expect((await ingestImage(phonePhoto(jpeg, orientation, !littleEndian))).hash).toBe(image.hash);
		const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
		expect((await ingestImage(phonePhoto(jpeg, orientation, littleEndian, scan))).hash).toBe(image.hash);
		expect((await ingestImage(image.bytes)).hash).toBe(image.hash);
	});

	test("omits neutral, invalid and out-of-bounds JPEG orientation data", async () => {
		const jpeg = jpegFixture();
		const badOffset = phonePhoto(jpeg, 6, false);
		badOffset.writeUInt32BE(0xffff_ffff, 16);
		const badCount = phonePhoto(jpeg, 6, true);
		badCount.writeUInt16LE(0xffff, 20);
		for (const photo of [phonePhoto(jpeg, 1, true), phonePhoto(jpeg, 9, true), badOffset, badCount]) {
			expect((await ingestImage(photo)).bytes).toEqual(jpeg);
		}
	});

	test("a WebP stays decodable with its color profile and pixels after stripping EXIF and XMP", async () => {
		const { webp, pixels } = await webpFixture();
		const image = await ingestImage(webp);
		expect(image.bytes.includes("GPS")).toBe(false);
		expect(image.bytes.includes("sRGB profile")).toBe(true);
		expect(image.bytes.includes(pixels)).toBe(true);
		expect([image.bytes.readUInt32LE(4), image.bytes[20]]).toEqual([image.bytes.length - 8, 0x20]);
		expect(await new Bun.Image(image.bytes).png().toBuffer()).toEqual(await new Bun.Image(webp).png().toBuffer());
		expect(image).toMatchObject({ mediaType: "image/webp", width: 6, height: 4 });
	});

	test("keeps every frame of an animated GIF", async () => {
		const image = await ingestImage(gifFixture({ comment: "made-at-home" }));
		expect(includes(image.bytes, "made-at-home")).toBe(false);
		expect(Buffer.compare(image.bytes, gifFixture())).toBe(0);
		expect(image).toMatchObject({ mediaType: "image/gif", width: 2, height: 2 });
	});
});
