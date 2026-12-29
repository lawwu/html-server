# Sheets

A **sheet** is a spreadsheet people and agents change together in the browser: tabs,
formulas that reach across them, charts, number formats, and everyone's edits as they are made.

## Start one

On **Artifacts**, press **New**, choose **Sheet** and give it a title. It starts private: use
**Share** to invite people as readers or editors ([Collaborators](collaborators.md)). The
**Sheets** tab lists the ones you can find.

From the command line, send its content. `html-server types sheet` prints an example:

```sh
html-server types sheet > costs.json
html-server new sheet costs.html costs.json
```

An Excel or CSV file works too: see [Excel and CSV files](#excel-and-csv-files).

## Work in it

Editors type in the grid or in the bar above it. Everyone else who can open a sheet, commenters
included, sees it change live and can select, copy and find.

| To | Do |
| --- | --- |
| Write a formula | Type `=`, then click or drag over cells to point at them, on any tab |
| Edit a cell | Enter, F2 or a double click. Escape leaves it as it was |
| Fill down or across | Drag the square at the corner of the selection, or **⌘D** and **⌘R** |
| Insert, delete, sort, freeze | **Rows and columns** in the toolbar |
| Go to a cell | Type `B12` or `Rates!A1` in the box at the left of the formula bar |
| Find in every tab | **⌘F** |
| Rename a tab | Double-click it |
| Undo | **⌘Z**. It takes back your own changes, not other people's |

Typing `12.5%`, `$40` or `2027-03-01` sets the cell's format too. Start with `'` to keep
something as text. Sorting leaves headings where they are. Formulas follow when rows,
columns and tabs are inserted, moved, renamed or deleted.

Offline edits wait in the open tab until the connection is back.

## Formulas

Formulas read as in Excel and Google Sheets: `=SUM(B2:B9)*(1+Rates!B1)`, `=A:A`, `$A$1`,
`'Q3 plan'!C4`. There are 146 functions for math, statistics, text, dates, logic, lookups
(`XLOOKUP`, `INDEX`, `MATCH`, `SUMIFS`) and finance (`PMT`, `NPV`, `IRR`). The names appear as
you type.

A cell shows one value. A formula that gives several, such as `=UNIQUE(A1:A9)`, says
`#SPILL!`: use it inside another, as in `=TEXTJOIN(", ", TRUE, UNIQUE(A1:A9))`. Select a cell
that shows an error to read why.

## Charts

Select cells and press **Chart** in the toolbar. Choose column, bar, line, area, pie or scatter,
and give it a title. The first row of the cells names each series and the first column labels
the points. To leave columns out, separate the ranges with a comma: `A1:A9,D1:D9`. A chart
can show another tab's cells: `Budget!A1:C9`.

Drag a chart to move it and its corner to size it. With the keyboard, Tab to it: the arrow keys
move it, Shift and arrow keys size it, Enter opens its settings and Delete removes it. A chart
follows its cells when rows or columns are inserted or removed. It draws up to 8 series and
1,000 points.

## Excel and CSV files

Choose **Import Excel or CSV** from the menu under the sheet's name, or drop the file on the
grid. Its tabs are added after the open one, or replace an empty sheet. To start a sheet from
a file on the command line:

```sh
html-server new sheet costs.html costs.xlsx
```

An `.xlsx` file brings its values, formulas, formats, column widths, frozen rows and charts. If
something will be lost, such as merged cells, dropdowns or conditional formatting, you see what
before it is imported. A formula that uses a function sheets don't have keeps its last value.
Older `.xls` files and files with a password have to be saved as `.xlsx` first. In a CSV file,
cells that start with `=` come in as text, not formulas.

**Download as Excel** in the same menu gives the whole sheet, with working formulas and charts
Excel can edit. Excel has no `COUNTUNIQUE` or `JOIN`, so formulas that use a Google Sheets
function show an error there. **Download this tab as CSV** gives the open tab's values. Readers
can download too, as can scripts:

```sh
curl -OJ -H "Authorization: Bearer $TOKEN" "$URL/api/artifacts/costs.html/content?format=xlsx"
```

## Versions

A sheet is a [typed page](page-types.md), so it has versions, a share link and search. A
version is made one minute after the last edit, ten seconds after the last person leaves, or
when an editor presses **⌘S**. It is an HTML page of the values as they were, and it opens
without the editor: **Published version** in the menu. `=NOW()` and `=TODAY()` in it are
from when it was made.

A version published another way, by an agent or a restore, joins the open sheet. Edits not yet
in a version get one of their own first.

## Agents

- `create_from_type` with `"sheet"` makes one from rows of values.
- `read_sheet` gives a tab's values and formulas as they are now, and lists every formula
  that fails.
- `edit_sheet` sets cells, formats and charts, inserts and removes rows and columns, and adds
  or renames tabs. A chart is `{"sales": {"type": "column", "range": "A1:C9"}}`, by an id you
  choose: send only what changes, or `null` to delete it. People who have it open see each change land.

Over HTTP these are `GET` and `POST /api/artifacts/<name>/cells`:

```sh
curl -H "Authorization: Bearer $TOKEN" "$URL/api/artifacts/costs.html/cells?sheet=Items&range=A1:D20"
curl -H "Authorization: Bearer $TOKEN" -d '{"sheet":"Items","cells":{"B2":40,"B3":"=B2*2"}}' "$URL/api/artifacts/costs.html/cells"
```

## Limits

A tab holds 10,000 rows and 702 columns (to ZZ), a sheet 50 tabs and 900 KB. Excel files
can be up to 20 MB. Sheets have no conditional formatting, dropdowns, checkboxes, filters, merged
cells or comments on a cell yet.
