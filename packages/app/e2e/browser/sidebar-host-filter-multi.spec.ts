import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  addOfflineHostAndReload,
  addOfflineHostsAndReload,
  expectHostFilterRow,
  openSidebarHostFilter,
  openHostAppearanceSettings,
  leaveHostAppearanceSettings,
  selectAllHostsFilter,
  toggleHostFilter,
} from "../support/helpers/hosts";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";

const SECONDARY_HOST_ID = "host-filter-secondary";

test.describe("Sidebar host filter (multi-select)", () => {
  test.describe.configure({ timeout: 120_000 });

  test("drags a tab without selecting it and appends new hosts after reload", async ({ page }) => {
    await gotoAppShell(page);
    await addOfflineHostsAndReload(
      page,
      [
        { serverId: "lab", label: "Lab" },
        { serverId: "cloud", label: "Cloud" },
      ],
      { primaryLabel: "Mac" },
    );
    const local = page.getByTestId(`sidebar-host-filter-tab-${getServerId()}`);
    const cloud = page.getByTestId("sidebar-host-filter-tab-cloud");
    const tabs = page.locator('[data-testid^="sidebar-host-filter-tab-"]');
    await local.click();
    await expect(local).toHaveAttribute("aria-selected", "true");
    const all = await page.getByTestId("sidebar-host-filter-tab-all").innerText();
    const from = await cloud.boundingBox();
    const to = await local.boundingBox();
    if (!from || !to) throw new Error("Missing host tabs");
    const y = from.y + from.height / 2;
    const dragToFront = async () => {
      await page.mouse.move(from.x + from.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(from.x - 2, y, { steps: 5 });
      await page.mouse.move(to.x + to.width / 2, y, { steps: 12 });
    };
    await dragToFront();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(tabs).toHaveText([all, "Mac", "Lab", "Cloud"]);
    await expect.poll(async () => (await cloud.boundingBox())?.x).toBeCloseTo(from.x, 0);
    await expect(local).toHaveAttribute("aria-selected", "true");
    await dragToFront();
    await page.mouse.up();
    await expect(tabs).toHaveText([all, "Cloud", "Mac", "Lab"]);
    await expect(local).toHaveAttribute("aria-selected", "true");
    await addOfflineHostAndReload(page, { serverId: "dev", label: "Dev" });
    await expect(tabs).toHaveText([all, "Cloud", "Mac", "Lab", "Dev"]);
    await expect(local).toHaveAttribute("aria-selected", "true");
    await cloud.click();
    await expect(cloud).toHaveAttribute("aria-selected", "true");
  });

  test("edits and clears a tab label without renaming the machine", async ({ page }) => {
    await gotoAppShell(page);
    await addOfflineHostAndReload(page, {
      serverId: SECONDARY_HOST_ID,
      label: "Secondary Host",
      primaryLabel: "Primary Host",
    });
    const tab = page.getByTestId(`sidebar-host-filter-tab-${getServerId()}`);
    for (const label of ["Mac", ""]) {
      await openHostAppearanceSettings(page, getServerId());
      await page.getByTestId("host-short-label-edit-button").click();
      await page.getByTestId("host-short-label-modal-input").fill(label);
      await page.getByTestId("host-short-label-modal-submit").click();
      await expect(page.getByTestId("host-short-label-modal-input")).toHaveCount(0);
      await leaveHostAppearanceSettings(page);
      await expect(tab).toHaveText(label || "Primary Host");
      await expect(tab).toHaveAccessibleName("Primary Host");
    }
  });

  test("reveals a saved tab beyond the viewport and keeps both ends accessible", async ({
    page,
  }) => {
    await gotoAppShell(page);
    const hosts = Array.from({ length: 8 }, (_, i) => ({
      serverId: `overflow-${i}`,
      label: `Development machine ${i}`,
    }));
    await addOfflineHostsAndReload(page, hosts);
    const id = "overflow-7";
    const last = page.getByTestId(`sidebar-host-filter-tab-${id}`);
    await expect(last).not.toBeInViewport();
    await openSidebarHostFilter(page);
    await toggleHostFilter(page, id);
    await page.keyboard.press("Escape");
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(last).toBeInViewport({ ratio: 0.95 });
    await addOfflineHostsAndReload(page, []);
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(last).toBeInViewport({ ratio: 0.95 });
    await expect(page.getByTestId("sidebar-host-filter-tab-all")).toBeInViewport();
    await expect(page.getByTestId("sidebar-host-filter-trigger")).toBeInViewport();
    const mac = await page.evaluate(() => navigator.platform.startsWith("Mac"));
    await page.keyboard.press(mac ? "Meta+n" : "Control+n");
    await expect.poll(() => new URL(page.url()).searchParams.get("serverId")).toBe(id);
  });

  test("pins the sidebar to multiple selected hosts at once", async ({ page }) => {
    const seeded = await seedWorkspace({ repoPrefix: "host-filter-" });
    const serverId = getServerId();
    const workspaceRow = page.getByTestId(
      `sidebar-workspace-row-${serverId}:${seeded.workspaceId}`,
    );

    try {
      // A second (offline) host is enough to surface the host filter without a second daemon.
      await gotoAppShell(page);
      await addOfflineHostAndReload(page, { serverId: SECONDARY_HOST_ID, label: "Secondary Host" });
      await expect(workspaceRow).toBeVisible({ timeout: 30_000 });

      const trigger = page.getByTestId("sidebar-host-filter-trigger");
      const all = page.getByTestId("sidebar-host-filter-tab-all");
      const primary = page.getByTestId(`sidebar-host-filter-tab-${serverId}`);
      const secondary = page.getByTestId(`sidebar-host-filter-tab-${SECONDARY_HOST_ID}`);
      await expect(all).toHaveAttribute("aria-selected", "true");
      const originalUrl = page.url();
      await secondary.click();
      await expect(secondary).toHaveAttribute("aria-selected", "true");
      await expect(workspaceRow).toHaveCount(0);
      expect(page.url()).toBe(originalUrl);
      await primary.click();
      await expect(secondary).toHaveAttribute("aria-selected", "false");
      await expect(workspaceRow).toBeVisible();
      await all.click();
      await expect(all).toHaveAttribute("aria-selected", "true");
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await openSidebarHostFilter(page);
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expectHostFilterRow(page, serverId);
      await expectHostFilterRow(page, SECONDARY_HOST_ID);

      // Pin the primary host — its workspace stays visible.
      await toggleHostFilter(page, serverId);
      const primaryOption = page.getByTestId(`sidebar-host-filter-item-${serverId}`);
      const secondaryOption = page.getByTestId(`sidebar-host-filter-item-${SECONDARY_HOST_ID}`);
      await expect(primaryOption).toHaveAttribute("aria-checked", "true");
      await expect(secondaryOption).toHaveAttribute("aria-checked", "false");
      await expect(workspaceRow).toBeVisible();

      // Add the secondary host without clearing the primary. Under single-select this would replace
      // the primary and hide the workspace; multi-select keeps both pinned, so it stays visible.
      await toggleHostFilter(page, SECONDARY_HOST_ID);
      await expect(primaryOption).toHaveAttribute("aria-checked", "true");
      await expect(secondaryOption).toHaveAttribute("aria-checked", "true");
      await expect(workspaceRow).toBeVisible();

      // Drop the primary host — only the (empty) secondary host remains pinned, so the workspace hides.
      await toggleHostFilter(page, serverId);
      await expect(workspaceRow).toHaveCount(0, { timeout: 10_000 });

      // Back to all hosts — the workspace returns.
      await selectAllHostsFilter(page);
      await expect(workspaceRow).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await secondary.click();
      await page.getByTestId("sidebar-global-new-workspace").click();
      await expect
        .poll(() => new URL(page.url()).searchParams.get("serverId"))
        .toBe(SECONDARY_HOST_ID);
      expect(new URL(page.url()).searchParams.has("projectId")).toBe(false);
      expect(new URL(page.url()).searchParams.has("dir")).toBe(false);
    } finally {
      await seeded.cleanup();
    }
  });
});
