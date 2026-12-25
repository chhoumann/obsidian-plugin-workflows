import { Plugin, requireApiVersion } from "obsidian";

export default class ReviewFixture extends Plugin {
	onload(): void {
		// Advisory: prefer-create-el suggests createSpan.
		this.addRibbonIcon("dice", "Greet", () => {
			activeDocument.body.createEl("span", { text: "Hello" });
		});
		// Guarded, so a 1.16.0 event is fine with a 1.13.4 floor.
		if (requireApiVersion("1.16.0")) {
			this.registerEvent(this.app.workspace.on("property-menu", () => {}));
		}
	}
}
