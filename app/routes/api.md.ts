import { markdownDocResponse } from "~/lib/docs";

export function loader() {
	return markdownDocResponse("api.md");
}
