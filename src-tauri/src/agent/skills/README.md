# Bundled article illustration skill

`baoyu-article-illustrator/` contains the complete upstream skill and supporting
files retrieved on 2026-11-26 with:

```sh
npx skills use 'https://github.com/jimliu/baoyu-skills' --skill 'baoyu-article-illustrator'
```

Upstream: https://github.com/jimliu/baoyu-skills
Skill version: 1.117.4 (see SKILL.md). Relative references resolve inside the skill
directory. Packaged applications embed the planning instructions and selected
style/palette references at compile time; they do not read the developer's home
skill directory or run npx at application startup.

The application adapter must preserve the raster-only contract. It must save a
source document, outline, and complete per-image prompt files before rendering.
The product adapter uses sketch-notes/macaron, Chinese labels, balanced density,
16:9 and no watermark. Interactive CLI preference/confirmation steps are adapted
to the material-generation flow; no standalone article generation was requested.
Unavailable rendering must be reported explicitly; never manufacture a vector
or text-card substitute. Existing archived user documents are not rewritten.

Without a configured raster service, the product has a separate Mermaid branch
explicitly requested by the user. It does not invoke or reinterpret this skill.
