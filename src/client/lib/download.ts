export const downloadFileInBrowser = (filename: string, mediaType: string, bytes: Uint8Array): void => {
	const objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mediaType }));
	try {
		const anchor = document.createElement("a");
		anchor.href = objectUrl;
		anchor.download = filename;
		document.body.appendChild(anchor);
		anchor.click();
		anchor.remove();
	} finally {
		window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
	}
};
