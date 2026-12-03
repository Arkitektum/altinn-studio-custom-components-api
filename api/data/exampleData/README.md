# `api/data/exampleData`

The default example data root, read by [`api/utils/exampleFiles.mjs`](../../utils/exampleFiles.mjs) when `EXAMPLE_DATA_DIR` is not set. Most examples come from the FtPB testmotor instead, so only main form examples the testmotor does not hold are kept here. Subform examples are never read from disk.

## Contents

| Path               | What it holds                                   |
| ------------------ | ----------------------------------------------- |
| [`forms/`](forms/) | Main form example XML, one folder per data type |
