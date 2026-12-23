import { measureRestingComposerControls } from "./restingComposerControlsMeasurement";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { ComposerContextWindow } from "./ComposerContextWindow";

it("shows a stationary context ring and localized counts on hover and keyboard focus", async () => {
  await using screen = await render(
    <ComposerContextWindow usedTokens={320000} maxTokens={400000} />,
    { locale: "vi" },
  );
  const trigger = screen.getByRole("button");
  expect(
    trigger.element().querySelector("svg")?.classList.contains("text-warning-foreground"),
  ).toBe(true);
  await trigger.hover();
  await expect.element(page.getByText("Đầy 80%")).toBeVisible();
  await expect.element(page.getByText("320k / 400k token đã dùng")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await screen.rerender(<ComposerContextWindow usedTokens={900} maxTokens={1000} />);
  expect(trigger.element().querySelector("svg")?.classList.contains("text-error-foreground")).toBe(
    true,
  );
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByText("Đầy 90%")).toBeVisible();
});

it("opens on click and omits the percentage when the limit is unknown", async () => {
  await using screen = await render(<ComposerContextWindow usedTokens={12345} maxTokens={null} />);
  const trigger = screen.getByRole("button");
  await trigger.click();
  await expect.element(page.getByText("12k tokens used")).toBeVisible();
  expect(trigger.element().getAttribute("aria-label")).not.toContain("%");
  await screen.rerender(<ComposerContextWindow usedTokens={79} maxTokens={100} />);
  expect(trigger.element().querySelector("svg")?.classList.contains("text-muted-foreground")).toBe(
    true,
  );
});

it("reserves the ring and its gap when measuring the narrow footer", async () => {
  const controls = (show: boolean) => (
    <div data-testid="controls" className="flex gap-1">
      <div data-chat-provider-model-picker="" style={{ width: 80, minWidth: 40 }}>
        Model
      </div>
      {show && <ComposerContextWindow usedTokens={20} maxTokens={100} />}
    </div>
  );
  await using screen = await render(controls(false));
  const host = screen.getByTestId("controls").element() as HTMLElement;
  const before = measureRestingComposerControls(host)!;
  await screen.rerender(controls(true));
  const after = measureRestingComposerControls(host)!;
  const width = screen.getByRole("button").element().getBoundingClientRect().width;
  expect(width).toBeGreaterThan(0);
  expect(after.minimumFixedWidth - before.minimumFixedWidth).toBe(width + after.gap);
  expect(after.naturalFixedWidth - before.naturalFixedWidth).toBe(width + after.gap);
});
