import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { buildBoxClient } from "./scripts/build-box-client";
import { hostModules } from "./scripts/host-modules";

const boxes = fileURLToPath(new URL("./src/boxes", import.meta.url));

// @approved
//  A package's host chunk re-exports it by name, since a CommonJS package
// such as React would otherwise leave its chunk only a default export. The
// names are the installed package's own.
const hostChunks: Plugin = {
	name: "host-chunks",
	apply: "build",
	buildStart() {
		for (const [specifier, name] of Object.entries(hostModules)) {
			const id = specifier.startsWith("@/") ? specifier : `\0host:${specifier}`;
			this.emitFile({ type: "chunk", id, name, preserveSignature: "strict" });
		}
	},
	resolveId: (id) => (id.startsWith("\0host:") ? id : undefined),
	async load(id) {
		if (!id.startsWith("\0host:")) return;
		const specifier = id.slice("\0host:".length);
		const names = Object.keys(await import(specifier)).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
		return `export { ${names.join(", ")} } from "${specifier}";`;
	},
};

// The build's import map; Vite moves it before the first module script. It
// names each host chunk by its content hash, so a page never runs a Box on a
// React that a browser or proxy cached from an earlier build. The dev server
// resolves a Box client's imports itself.
const importMap: Plugin = {
	name: "import-map",
	apply: "build",
	transformIndexHtml: (_, { bundle }) => {
		const chunks = Object.values(bundle!); // A build always passes its bundle.
		const imports = Object.fromEntries(
			Object.entries(hostModules).map(([specifier, name]) => [
				specifier,
				`/${chunks.find((chunk) => chunk.type === "chunk" && chunk.isEntry && chunk.name === name)!.fileName}`, // hostChunks emits every one.
			]),
		);
		return [{ tag: "script", attrs: { type: "importmap" }, children: JSON.stringify({ imports }), injectTo: "head" }];
	},
};

/** @approved Every built-in Box's client builds into `dist/boxes/<id>` after the host; a sandboxed one has none. */
const builtInBoxClients: Plugin = {
	name: "built-in-box-clients",
	apply: "build",
	async closeBundle() {
		for (const id of readdirSync(boxes))
			await buildBoxClient(join(boxes, id), fileURLToPath(new URL(`./dist/boxes/${id}`, import.meta.url)));
	},
};

/** @approved The dev server serves a built-in Box's client module from its source, and a plugin's as `box:build` built it in `data/boxes`. */
const devBoxClients: Plugin = {
	name: "dev-box-clients",
	apply: "serve",
	configureServer(server) {
		server.middlewares.use((request, _, next) => {
			const id = /^\/boxes\/([^/]+)\/client\.js(?:\?|$)/.exec(request.url ?? "")?.[1];
			if (id !== undefined) request.url = existsSync(join(boxes, id)) ? `/src/boxes/${id}/client.tsx` : `/data/boxes/${id}/dist/client.js`;
			next();
		});
	},
};

export default defineConfig({
	plugins: [
		react({ refreshExclude: [/\/src\/(?:server|shared)\//] }),
		tailwindcss(),
		importMap,
		hostChunks,
		builtInBoxClients,
		devBoxClients,
	],
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
		},
	},
	server: {
		host: "127.0.0.1",
		allowedHosts: ["tan-server.taild926e3.ts.net"],
		port: 5173,
		fs: { strict: "extended" },
		proxy: {
			"/api": `http://127.0.0.1:${process.env.PORT ?? 3000}`,
			// @approved A sandboxed Box's frame code is served by the server, as in production.
			"^/boxes/[^/]+/ui\\.(?:js|css)$": `http://127.0.0.1:${process.env.PORT ?? 3000}`,
		},
	},
	build: {
		outDir: "dist",
	},
});
