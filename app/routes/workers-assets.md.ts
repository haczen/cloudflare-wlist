import { markdownDocResponse } from "~/lib/docs";

export function loader() {
	return markdownDocResponse("workers-assets.md");
}
