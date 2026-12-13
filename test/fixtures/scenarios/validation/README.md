# Candidate validation fixtures

Purpose-built sources for `test/unit/candidateValidation.test.ts`, which
copies them into a temporary workspace and checks them with the fixture's real
Ruff 0.17.6 (`npm run fixture`) and Python.

- `report.py`: a `print` (T201, the selected finding) in a method that does
  not use `self` (PLR6301, an existing unrelated finding).
- `report.fixed.py`: the print replaced by the module's logger. Removes T201;
  PLR6301 remains.
- `report.unindented.py`: the same replacement with its indentation lost, as
  small models often propose. Python rejects it.
- `summary.py` and `summary.printing.py`: a second edited file, clean and with
  a newly introduced print, for multi-file candidates.
