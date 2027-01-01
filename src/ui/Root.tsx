import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { BrandMark } from "./components/BrandMark";
import { DiffNavigationStatus } from "./components/DiffNavigationStatus";
import { navigate, useRoutePath } from "./router";
import { initUiState } from "./utils/uiState";

const App = lazy(() => import("./App").then((module) => ({ default: module.App })));
const PlanReviewApp = lazy(() =>
	import("./components/PlanReviewApp").then((module) => ({ default: module.PlanReviewApp })),
);
const MockupReviewApp = lazy(() =>
	import("./components/MockupReviewApp").then((module) => ({ default: module.MockupReviewApp })),
);
const PrReviewApp = lazy(() =>
	import("./components/PrReviewApp").then((module) => ({ default: module.PrReviewApp })),
);

/**
 * Top-level view switch. diffing has three surfaces — the local diff review
 * (`/`), the plan review (`/plan`, `/plan/:id`), the mockup review
 * (`/mockup`, `/mockup/:id`), and the GitHub PR review (`/gh/pr`) — and only
 * one mounts at a time, so the inactive surfaces'
 * hooks (and their data fetching) never run.
 *
 * Also hydrates UI State asynchronously on initial mount with a polished
 * loading surface.
 */
function hasLocalOverride(): boolean {
	if (typeof window === "undefined") return false;
	return new URLSearchParams(window.location.search).get("local") === "1";
}

export function Root() {
	const path = useRoutePath();
	const [loaded, setLoaded] = useState(false);
	// When the server is in PR mode but the user landed on `/` (bookmark, stale
	// tab, or an older CLI that opened the root URL), redirect to `/gh/pr` on
	// initial mount so <PrReviewApp> mounts without flashing <App>. Explicit
	// navigation via `/?local=1` skips the redirect and avoids bouncing back.
	const initialRedirectCheckedRef = useRef(
		path === "/gh/pr" ||
			path.startsWith("/gh/pr/") ||
			path.startsWith("/plan") ||
			path.startsWith("/mockup") ||
			path !== "/" ||
			hasLocalOverride(),
	);
	const [prRedirectChecked, setPrRedirectChecked] = useState(
		initialRedirectCheckedRef.current,
	);

	useEffect(() => {
		initUiState().then(() => {
			setLoaded(true);
		});
	}, []);

	useEffect(() => {
		if (initialRedirectCheckedRef.current) {
			setPrRedirectChecked(true);
			return;
		}
		if (path !== "/" || hasLocalOverride()) {
			initialRedirectCheckedRef.current = true;
			setPrRedirectChecked(true);
			return;
		}
		let cancelled = false;
		fetch("/api/gh/session")
			.then(async (res) => {
				if (cancelled) return;
				if (!res.ok) return;
				const body = (await res.json().catch(() => null)) as {
					prMode?: boolean;
				} | null;
				// Only redirect when the server is actually in PR mode (200 + prMode:true).
				if (body?.prMode === true) {
					navigate("/gh/pr", { replace: true });
				}
			})
			.catch(() => {
				// Network blip — stay on local review.
			})
			.finally(() => {
				if (!cancelled) {
					initialRedirectCheckedRef.current = true;
					setPrRedirectChecked(true);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [path]);

	if (!loaded || !prRedirectChecked) return <ReviewLoading />;

	let page;

	if (path === "/plan" || path.startsWith("/plan/")) {
		page = <PlanReviewApp />;
	} else if (path === "/mockup" || path.startsWith("/mockup/")) {
		page = <MockupReviewApp />;
	} else if (path === "/gh/pr" || path.startsWith("/gh/pr/")) {
		page = <><PrReviewApp /><DiffNavigationStatus key={path} /></>;
	} else {
		page = <><App /><DiffNavigationStatus key={path} /></>;
	}
	return <Suspense fallback={<ReviewLoading />}>{page}</Suspense>;
}

function ReviewLoading() {
	return (
		<div className="boot-loader" role="status" aria-live="polite">
			<BrandMark size={40} className="boot-loader-mark" />
			<div className="boot-loader-spinner" aria-hidden="true" />
			<span className="boot-loader-label">Loading review session…</span>
		</div>
	);
}
