# `api/data/exampleData/forms`

Example XML for main forms the FtPB testmotor holds no data for, served through `/api/exampleData` and counted by the catalogue drift check. The files are read by [`api/utils/exampleFiles.mjs`](../../../utils/exampleFiles.mjs).

- **Folder names:** each subfolder is named after a data type (the `dataType` in the app catalogue), not after an app. A folder is only read when exactly one tracked app has that data type, since there is no way to tell which app it belongs to otherwise. The testmotor's own examples are used first, so a folder only matters for an app the testmotor does not hold.
- **File names:** only `.xml` files are read. A numeric prefix such as `01_` sets the order and is stripped from the label, as is the extension, so `01_Maksimumsversjon.xml` is offered as `Maksimumsversjon`. Files are sorted by name, numerically, so `2_` comes before `10_`.
- **Location:** `EXAMPLE_DATA_DIR` can point at another example data root, which then holds its own `forms/` folder in place of this one.

Use synthetic example data only.

## Contents

| Path                                                                           | What it holds                                               |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| [`HoeringOgOffentligEttersynUttalelse/`](HoeringOgOffentligEttersynUttalelse/) | Example for `hoeringettersynuttalelse-v2` (`uttalelse.xml`) |
