import { createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LandscapeIconRail, SidebarNav } from "../components/Navigation";
import { MobileNavDrawer } from "../components/MobileNavDrawer";
import { IngestView } from "../views/IngestView";
import { APP_VERSION, IS_GAMIFY_LITE } from "../lib/appFlavor";

describe("Discover (ingest) always-visible on Full public builds", () => {
  it("renders Discover in SidebarNav, LandscapeIconRail, and MobileNavDrawer", () => {
    const sidebar = render(createElement(SidebarNav));
    expect(screen.getByText("Discover")).toBeInTheDocument();
    sidebar.unmount();

    const rail = render(createElement(LandscapeIconRail));
    expect(screen.getByRole("button", { name: "Discover" })).toBeInTheDocument();
    rail.unmount();

    const drawer = render(createElement(MobileNavDrawer, { open: true, onClose: () => {} }));
    expect(screen.getByText("Discover")).toBeInTheDocument();
    drawer.unmount();
  });

  it("renders IngestView cleanly with For You, Releases, Sonic Lab & Direct Local Upload only", () => {
    render(createElement(IngestView));
    expect(screen.getByTestId("discover-tab-for_you")).toBeInTheDocument();
    expect(screen.getByTestId("discover-tab-releases")).toBeInTheDocument();
    expect(screen.getByTestId("discover-tab-sonic_lab")).toBeInTheDocument();
    const ingestTab = screen.getByTestId("discover-tab-ingest");
    expect(ingestTab).toBeInTheDocument();

    fireEvent.click(ingestTab);
    expect(screen.getByText("Direct Local Upload to Navidrome")).toBeInTheDocument();
    expect(screen.queryByLabelText("Search YouTube Music or paste URL")).not.toBeInTheDocument();
  });

  it("exposes synchronized 2.8.2-dev Full version", () => {
    expect(IS_GAMIFY_LITE).toBe(false);
    expect(APP_VERSION).toBe("2.8.2-dev");
  });
});
