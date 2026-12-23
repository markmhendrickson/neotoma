import { useRef } from "react";
import { SiteFooter, SiteHeader } from "../onepager/SiteChrome";
import { usePageVisualMotion } from "../onepager/viewport_motion";
import { staticAssetPath } from "@/site/spa_path";
import { sendCtaClick } from "@/utils/analytics";
import "../onepager/onepager.css";
import {
  ATELES_AIMS,
  ATELES_CLOSING,
  ATELES_ESSAY_URL,
  ATELES_HERO,
  ATELES_REPO_URL,
  ATELES_STANDS,
  NEOTOMA_URL,
  type AtelesAim,
} from "./ateles_copy";

const IMAGE_WIDTH = 1280;
const IMAGE_HEIGHT = 832;

function AimFigure({ aim, eager }: { aim: AtelesAim; eager: boolean }) {
  const base = `/brand/ateles/${aim.image}`;
  return (
    <figure className="plan-step-art">
      <img
        src={staticAssetPath(`${base}.webp`)}
        alt={aim.alt}
        width={IMAGE_WIDTH}
        height={IMAGE_HEIGHT}
        loading={eager ? "eager" : "lazy"}
        decoding="async"
      />
    </figure>
  );
}

/** The /ateles page: five design aims for agent work and authority, then what holds today. */
export function AtelesPage() {
  const pageRef = useRef<HTMLElement>(null);
  usePageVisualMotion(pageRef);
  return (
    <div>
      <a className="plan-skip" href="#plan-content">
        Skip to content
      </a>
      <main className="plan plan-home" id="top" ref={pageRef}>
        <section className="plan-sheet plan-hero plan-ground-paper" aria-labelledby="ateles-title">
          <SiteHeader home currentHref="/ateles" />
          <div className="plan-hero-copy" id="plan-content" tabIndex={-1}>
            <div>
              <p className="plan-label">{ATELES_HERO.kicker}</p>
              <h1 id="ateles-title">{ATELES_HERO.headline}</h1>
            </div>
            <div className="plan-hero-aside">
              <p className="plan-lede">{ATELES_HERO.lede}</p>
              <div className="plan-actions">
                <a
                  href={ATELES_ESSAY_URL}
                  className="plan-btn plan-btn-primary"
                  onClick={() => sendCtaClick("ateles_essay")}
                >
                  {ATELES_HERO.essayLabel}
                </a>
                <a
                  href={ATELES_REPO_URL}
                  className="plan-btn"
                  onClick={() => sendCtaClick("ateles_repository")}
                >
                  {ATELES_HERO.repoLabel}
                </a>
              </div>
            </div>
          </div>
        </section>

        <section className="plan-sheet plan-ground-paper" aria-label="Design aims" id="aims">
          <ol className="plan-section-cut">
            {ATELES_AIMS.map((aim, index) => (
              <li key={aim.id} id={aim.id}>
                <div className="plan-step-copy">
                  <span className="plan-label">{aim.kicker}</span>
                  <h2>{aim.heading}</h2>
                  <p>{aim.body}</p>
                </div>
                <AimFigure aim={aim} eager={index === 0} />
              </li>
            ))}
          </ol>
        </section>

        <section className="plan-sheet plan-ground-band" aria-labelledby="ateles-stands" id="today">
          <header className="plan-sheet-head">
            <h2 id="ateles-stands">{ATELES_STANDS.heading}</h2>
          </header>
          <ul className="plan-body">
            {ATELES_STANDS.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

        <section
          className="plan-sheet plan-ground-paper"
          aria-labelledby="ateles-closing"
          id="read"
        >
          <header className="plan-sheet-head">
            <h2 id="ateles-closing">{ATELES_CLOSING.heading}</h2>
          </header>
          <p className="plan-body">
            The Ateles repository (<a href={ATELES_REPO_URL}>{ATELES_REPO_URL}</a>) is open source
            under the MIT license. Read “Who said the agent could?” (
            <a href={ATELES_ESSAY_URL}>{ATELES_ESSAY_URL}</a>) for the reasoning, or visit Neotoma (
            <a href={NEOTOMA_URL}>{NEOTOMA_URL}</a>) for the system of record underneath.
          </p>
        </section>
      </main>
      <SiteFooter routePath="/ateles" spanishAvailable={false} />
    </div>
  );
}
