// The modules a Box client shares with the host, each specifier to the name
// of the host chunk the host build emits it as. The page's import map
// resolves a Box client's imports of them to those chunks, and a Box client's
// build leaves them as imports.
export const hostModules = {
	react: "host-react",
	"react/jsx-runtime": "host-react-jsx-runtime",
	"react-dom": "host-react-dom",
	"@tanstack/react-query": "host-react-query",
	"@sinclair/typebox": "host-typebox",
	"@sinclair/typebox/value": "host-typebox-value",
	"@/box-sdk/client": "host-box-sdk-client",
	"@/box-sdk/shared": "host-box-sdk-shared",
};
