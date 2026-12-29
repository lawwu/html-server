# Slides

A slide deck is a page of the [`slides` type](page-types.md): its content is a small JSON
document, and you can change it in the browser, through an agent or from the command line.
Every way makes a new version of the same page.

## Start a deck

Choose **New → Slides** in the library and give it a title. It opens in the editor. To start
from an agent or a file, see [Create and update a typed page](page-types.md#create-and-update-a-typed-page).

## Edit in the browser

Open the deck and choose **Edit**. The button shows for people who may edit the page.

- **Type on the slide.** Click any text to change it. Enter adds a bullet or goes to the next
  part, Tab goes through a table's cells, and Esc goes back to the list of slides.
- **Add** puts another part on the slide: a label, subtitle, text, bullets, columns, a table,
  a big number, a quote, code or an image. The buttons after it change or remove the part you
  are in, such as a table's rows. A part left empty isn't published.
- **Slides** are down the side. Drag one to move it, or use the buttons. From the keyboard,
  the arrow keys go through them, Alt with an arrow moves one, and Delete removes it.
- **Undo** with ⌘Z or Ctrl+Z, duplicate a slide with ⌘D or Ctrl+D, and save with ⌘S or Ctrl+S.

The first slide is the deck's own title, subtitle, author and date, so it always comes first.
Slides keep the deck's layout: parts are stacked in a set order and can't be placed freely.

**Save as new version** publishes your changes. Until then they are a draft in your browser
tab. Two people don't see each other type: if someone saved while you were editing, you choose
whether to save yours as the newest version or discard them. Theirs stays in the history.

Images are stored inside the deck, made small enough to fit. A deck holds up to 1 MB
in all, which is about five large images.

## Present

**Present** shows the slides full screen. → or space goes on, ← goes back, 1 to 9 go to a
slide, Home and End to the first and last, and Esc ends it. Speaker notes stay hidden; press
**N** outside a presentation to read them.

A deck published before the Present button existed can be presented too, but keeps its own
controls on screen until it is next saved.

## PowerPoint and PDF

**Download PowerPoint** is in the menu under the deck's title. Text, bullets, columns, tables
and speaker notes are PowerPoint's own, so they can be edited there. Fonts and line breaks can
differ a little from the page. PNG, JPEG and GIF images are included; an image in another
format or on another site is replaced by its description. Over HTTP:

```bash
curl -OJ "$SERVER/api/artifacts/decks%2Fq3-review.html/content?format=pptx"
```

For a PDF, choose **Page alone** in the same menu and print it: there is one slide per page.
