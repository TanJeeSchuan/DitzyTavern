/** Keeps an element's height in a custom property on the story stage, so the story can stay clear of what floats over it. */
export const publishStageHeight = (element: HTMLElement, property: `--${string}`) => {
	const stage = element.closest<HTMLElement>(".story-stage");
	if (stage === null) return;
	const observer = new ResizeObserver(() => stage.style.setProperty(property, `${element.offsetHeight}px`));
	observer.observe(element);
	return () => {
		observer.disconnect();
		stage.style.removeProperty(property);
	};
};
