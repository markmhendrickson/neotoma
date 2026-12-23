// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { LocaleProvider } from "@/i18n/LocaleContext";
import { AtelesPage } from "./AtelesPage";
import {
  ATELES_AIMS,
  ATELES_ESSAY_URL,
  ATELES_HERO,
  ATELES_REPO_URL,
  ATELES_STANDS,
  NEOTOMA_URL,
} from "./ateles_copy";

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
});

function mount() {
  window.history.replaceState({}, "", "/ateles");
  return render(
    <MemoryRouter initialEntries={["/ateles"]}>
      <LocaleProvider>
        <AtelesPage />
      </LocaleProvider>
    </MemoryRouter>
  );
}

describe("the /ateles page", () => {
  it("states the question and the two hero destinations", () => {
    mount();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(ATELES_HERO.headline);
    expect(screen.getByRole("link", { name: ATELES_HERO.essayLabel })).toHaveAttribute(
      "href",
      ATELES_ESSAY_URL
    );
    expect(screen.getByRole("link", { name: ATELES_HERO.repoLabel })).toHaveAttribute(
      "href",
      ATELES_REPO_URL
    );
  });

  it("renders the five design aims in order, each framed as an aim", () => {
    mount();
    const aims = document.querySelectorAll("#aims ol > li");
    expect(aims).toHaveLength(5);
    expect(ATELES_AIMS).toHaveLength(5);
    ATELES_AIMS.forEach((aim, index) => {
      const item = aims[index] as HTMLElement;
      expect(within(item).getByRole("heading", { level: 2 })).toHaveTextContent(aim.heading);
      expect(item).toHaveTextContent(aim.body);
      expect(item).toHaveTextContent(`0${index + 1} · Design aim`);
    });
  });

  it("shows five illustrations with their alt text, the first eager and the rest lazy", () => {
    mount();
    const images = Array.from(document.querySelectorAll<HTMLImageElement>("#aims img"));
    expect(images).toHaveLength(5);
    images.forEach((img, index) => {
      const aim = ATELES_AIMS[index];
      expect(img.getAttribute("src")).toMatch(new RegExp(`/brand/ateles/${aim.image}\\.webp$`));
      expect(img.getAttribute("alt")).toBe(aim.alt);
      expect(img.getAttribute("alt")).not.toBe("");
      expect(img.getAttribute("loading")).toBe(index === 0 ? "eager" : "lazy");
      expect(img.getAttribute("width")).toBe("1280");
      expect(img.getAttribute("height")).toBe("832");
    });
  });

  it("states every current limit under 'Where it stands today'", () => {
    mount();
    const section = document.getElementById("today") as HTMLElement;
    expect(within(section).getByRole("heading", { level: 2 })).toHaveTextContent(
      ATELES_STANDS.heading
    );
    const items = Array.from(section.querySelectorAll("li")).map((li) => li.textContent);
    expect(items).toEqual([...ATELES_STANDS.items]);
    expect(section).toHaveTextContent("reference implementation with a single operator today");
    expect(section).toHaveTextContent("not every write is signed");
    expect(section).toHaveTextContent("not a package you install");
  });

  it("closes with the repository, the essay and Neotoma", () => {
    mount();
    const closing = document.getElementById("read") as HTMLElement;
    const hrefs = Array.from(closing.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([ATELES_REPO_URL, ATELES_ESSAY_URL, NEOTOMA_URL]);
  });

  it("says Spanish is not available instead of linking to the Spanish home page", () => {
    mount();
    const nav = screen.getByRole("navigation", { name: "Language" });
    // English-only page: neither choice may link away to the home page of the other language.
    expect(nav.querySelectorAll("a")).toHaveLength(0);
    expect(nav.querySelector('[data-locale-choice="en"]')).toHaveAttribute("aria-current", "page");
    expect(within(nav).queryByRole("link", { name: /Español/ })).toBeNull();
    expect(nav).toHaveTextContent("Español (not available for this page)");
  });

  it("does not carry the retired security-boundary sentence or retired category wording", () => {
    mount();
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/security boundary/i);
    expect(text).not.toMatch(/memory layer|state layer|memory engine|immutable/i);
  });
});
