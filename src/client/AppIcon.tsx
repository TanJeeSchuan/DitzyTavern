import { createContext, useContext, useState, type ReactNode } from "react";
import { SegmentedControl } from "@/components/ui/segmented-control";

const storageKey = "ditzytavern-app-icon";
const foxtail = { name: "Foxtail", src: "/icons/foxtail.svg" };
const icons = [
	{ name: "Last Word", src: "/icons/last-word.svg" },
	{ name: "Liquid Ink", src: "/icons/liquid-ink.svg" },
	foxtail,
	{ name: "Dog Ear", src: "/icons/dog-ear.svg" },
	{ name: "Fold", src: "/icons/fold.svg" },
];
const IconContext = createContext<{ src: string; select: (src: string) => void } | null>(null);

export function AppIconProvider({ children }: { children: ReactNode }) {
	const [src, setSrc] = useState(() => {
		const saved = localStorage.getItem(storageKey);
		return icons.find((icon) => icon.src === saved)?.src ?? foxtail.src;
	});
	const select = (next: string) => {
		localStorage.setItem(storageKey, next);
		setSrc(next);
	};
	return (
		<IconContext value={{ src, select }}>
			<link rel="icon" type="image/svg+xml" href={src} />
			{children}
		</IconContext>
	);
}

export function AppIcon({ className, alt }: { className?: string; alt: string }) {
	return <img className={className} src={useContext(IconContext)!.src} alt={alt} />;
}

export function AppIconPicker() {
	const { src, select } = useContext(IconContext)!;
	return (
		<div className="app-icon-picker">
			<div className="mb-2 flex items-center justify-between text-xs">
				<strong>App icon</strong>
				<span className="text-muted-foreground">{icons.find((icon) => icon.src === src)?.name}</span>
			</div>
			<SegmentedControl
				label="App icon"
				value={src}
				onValueChange={select}
				options={icons.map((icon) => ({
					value: icon.src,
					label: <img src={icon.src} alt={icon.name} title={icon.name} />,
				}))}
			/>
		</div>
	);
}
