---
name: Postgres Backup
colors:
  background: "#F3F5F4"
  surface: "#FFFFFF"
  sunken: "#E8ECEB"
  line: "#D3DAD8"
  edge: "#75847F"
  ink: "#14201E"
  muted: "#54635F"
  good: "#0B6E4C"
  good-fill: "#067F5C"
  good-soft: "#DDF1E8"
  warn: "#855300"
  warn-fill: "#BD821A"
  warn-soft: "#FBEBCB"
  bad: "#A81E3A"
  bad-fill: "#D63150"
  bad-soft: "#FBE2E6"
  live: "#1A5C9E"
  live-fill: "#2C79C5"
  live-soft: "#DEEBF8"
typography:
  title:
    fontFamily: Atkinson Hyperlegible Next
    fontSize: 28px
    fontWeight: 650
    lineHeight: 36px
  section:
    fontFamily: Atkinson Hyperlegible Next
    fontSize: 20px
    fontWeight: 650
    lineHeight: 28px
  body:
    fontFamily: Atkinson Hyperlegible Next
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
  small:
    fontFamily: Atkinson Hyperlegible Next
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
  code:
    fontFamily: Atkinson Hyperlegible Mono
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  control: 8px
  notice: 12px
  panel: 14px
spacing:
  related: 8px
  field: 20px
  panel: 20px
  section: 32px
components:
  page:
    backgroundColor: "{colors.background}"
    textColor: "{colors.ink}"
  page-hint:
    backgroundColor: "{colors.background}"
    textColor: "{colors.muted}"
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "{spacing.panel}"
  panel-hint:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted}"
  menu-current:
    backgroundColor: "{colors.sunken}"
    textColor: "{colors.ink}"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    height: 44px
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: 44px
  button-danger:
    backgroundColor: "{colors.bad}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    height: 44px
  state-good:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.good}"
  state-warn:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.warn}"
  state-bad:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.bad}"
  state-live:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.live}"
  notice-good:
    backgroundColor: "{colors.good-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.notice}"
  notice-warn:
    backgroundColor: "{colors.warn-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.notice}"
  notice-bad:
    backgroundColor: "{colors.bad-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.notice}"
  notice-live:
    backgroundColor: "{colors.live-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.notice}"
---

## Overview

**Who it is for.** Someone who looks after a few PostgreSQL databases, often next to their real work. They know what a database is, but not how `pg_dump` works.

**Two moments.** On a normal day they want to know in two seconds whether everything is safe, usually on a phone. On a bad day something is gone, and they want it back without making it worse.

**What that means.** The first thing on the first screen is a sentence that answers the question: "All databases are safe", or "2 of 4 databases are not safe". On the way to a restore there are few choices, the safe one comes first, and the words say what will happen.

**What people remember.** The strip: thirty days in one row, one mark per day. A gap or a hollow mark stands out before you have read anything.

**Character.** Calm and exact. A tool from a good workshop, not a dashboard that wants attention.

## Colors

**Colour says how something is doing, and nothing else.** Titles, links and buttons are ink. So green, amber, red and blue mean the same everywhere: good, look at this, wrong, busy. If a button were green, a green mark next to it would say nothing any more.

- `-fill` is for marks and lines (contrast of 3:1), the plain name is for text (4.5:1), and `-soft` is the background of a message.
- `edge` is for borders that people have to see, such as those of a field. `line` is only for decoration.
- The one exception is the button that destroys something. It is red.

The values are in [`web/src/app.css`](web/src/app.css), each with its dark version. Dark mode has its own tones, chosen for the dark background:

| | Light | Dark |
|---|---|---|
| background, surface, sunken | `#F3F5F4` `#FFFFFF` `#E8ECEB` | `#0E1413` `#161E1C` `#1F2927` |
| line, edge | `#D3DAD8` `#75847F` | `#2A3633` `#6A7A76` |
| ink, muted | `#14201E` `#54635F` | `#E7EDEB` `#9CABA7` |
| good: text, fill, soft | `#0B6E4C` `#067F5C` `#DDF1E8` | `#5CCB9A` `#1FB895` `#12322A` |
| warn | `#855300` `#BD821A` `#FBEBCB` | `#E9B454` `#D78707` `#38290E` |
| bad | `#A81E3A` `#D63150` `#FBE2E6` | `#F58A9C` `#DB3F62` `#401722` |
| live | `#1A5C9E` `#2C79C5` `#DEEBF8` | `#7DB9EE` `#4A94D8` `#142C42` |

## Typography

[Atkinson Hyperlegible Next](https://www.brailleinstitute.org/freefont/) was made to keep letters apart that look alike: `0` and `O`, `1`, `l` and `I`. That is worth a lot in an app full of host names, dates and sizes. Both fonts are part of the app, so the browser asks nobody else for them.

- `code` is for what a computer reads: hosts, files, commands. Not for numbers in a sentence.
- Numbers that stand under each other get the same width (`tabular-nums`). In a sentence they do not.
- Normal text is at least 16 px. 14 px is for the second line of a row, such as "Last backup 3 days ago".
- No capitals for emphasis, and sentence case everywhere: "Add database".

## Layout

- One column, at most 1024 px wide. Forms and settings are at most 672 px.
- From 1024 px on, the menu is on the left. Below that it is a bar at the bottom, where a thumb reaches it.
- It has to work at 375, 768, 1024 and 1440 px without scrolling sideways. The browser tests check that.
- Long names wrap, also in the middle of a word when there is no other way. They are never cut off, because the end of a name is often what makes it different.
- Everything that can be pressed is at least 44 px high.

## Components

They are in [`web/src/ui`](web/src/ui). Look there before you make something new.

- **State** (`state.tsx`): always an icon and a word. Every state has its own shape: check, triangle, cross, spinner, circle.
- **Notice** (`state.tsx`): a message on a soft background, with at most one button.
- **Strip** (`tape.tsx`): a full bar is a good backup, a bar with a dot is a day on which something needs a look (a warning, or one of several schedules failed), a hollow bar failed, a flat line is a day without. It can be read without colour, with the arrow keys and by a screen reader.
- **Button** (`button.tsx`): one `primary` per screen at most, for what people came to do. While it is busy it keeps its width and the focus.
- **Form** (`form.tsx`): labels are always visible. A mistake is shown under its field, and the first wrong field gets the focus. A form with changes warns before someone leaves it.
- **Dialog** (`dialog.tsx`): the browser's own `<dialog>`. Only for a question that has to be answered now. If it has one main field, the cursor starts there.
- **More** (`bits.tsx`): what most people never need is one click away, with a name that says what is inside.
- **Empty and broken** (`page.tsx`): an empty list says what will be there and how to begin. An error says what happened, and then what to do about it.

## Do's and Don'ts

- **Do** write as you would say it to a colleague. "Nothing accepts connections at 10.0.4.17:5432", not "ECONNREFUSED".
- **Do** say what will happen on the button: "Replace shop", not "OK".
- **Do** show the way back before something is overwritten.
- **Don't** use a colour for decoration, or a colour without a shape or a word.
- **Don't** use emoji, gradients or shadows to make something look important. Use its place and its words.
- **Don't** move things unless it says something, and never when someone has asked for less motion.
- **Don't** load anything from another website. The security rules of the page block it.

## Decisions

- 2026-12-22: The overview has a sentence as its title and not "Dashboard". It is the question people open the app with.
- 2026-12-22: Buttons are ink. Colour is kept for states.
- 2026-12-22: "Protected" needs a recent backup that worked. A schedule alone is not enough.
- 2026-12-22: Restoring into a new database comes first, because it cannot break anything. Replacing one asks for its name.
- 2026-12-22: No chart library. A strip and a bar are a few plain elements, and those are easier to make readable for everybody.
- 2026-12-22: The app asks for the password at the moment it is needed, and keeps what someone filled in.
- 2026-12-23: The cursor starts in the main field of a dialog. Before that it was on the close button.
- 2026-12-23: A form with one field shows its mistake only once, under the field.
- 2026-12-23: "Protected" looks at every schedule on its own, and at what is in the backups. One good schedule does not hide another that fails, and backups without the rows, or with only the rows, protect nothing.
- 2026-12-23: A backup that leaves something out says so where people choose one: in the list, on its page and before a restore. That it would empty a table is shown in red, because then rows are lost.
