import "react";

declare module "react" {
	interface CSSProperties {
		"--identity-hue"?: number;
		"--room-hue"?: number;
	}
}
