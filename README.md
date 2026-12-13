# SmellCoach

SmellCoach is a VS Code extension for exploring code smells. It shows findings
and analyzer documentation, uses a model to explain findings with citations to
your code, and lets you review suggested changes in VS Code's Refactor Preview.

## Install and use

1. In VS Code 1.140 or later, run **Extensions: Install from VSIX...** from the
   Command Palette and select the package. See [Package a VSIX](#package-a-vsix)
   to build one from source.
2. Open a Python project, such as the capstone booth project if you have it.
   Install Ruff in the project's `.venv` or `venv`. For example, from the
   project folder on macOS or Linux:

   ```bash
   python3 -m venv .venv
   .venv/bin/python -m pip install ruff
   ```

   On Windows, use `python -m venv .venv` and
   `.venv\Scripts\python.exe -m pip install ruff`. SmellCoach runs Ruff with
   `--isolated`, using its own rule selection.

3. Open **Code Smells** in the bottom panel and select a finding. With a model
   configured, choose **Explain** or **Suggest change**. If a suggestion passes
   validation, choose **Preview change** to review it. Save to recheck the file.

For Ruby, open a project with Reek in its `Gemfile` and run `bundle install` in
that project. SmellCoach runs Reek through Bundler.

## Configure a model

- **Local (default)**. Install Ollama, set `OLLAMA_CONTEXT_LENGTH=8192` in its
  environment before starting it, and run `ollama pull qwen2.5-coder:3b`.
  SmellCoach connects to `http://127.0.0.1:11434/v1` by default. If VS Code runs
  in WSL and Ollama runs on Windows, this address works with
  [mirrored networking](https://learn.microsoft.com/en-us/windows/wsl/networking#mirrored-mode-networking).
- **Hosted**. Set `smellCoach.model.provider` to `hosted` in VS Code User
  Settings. Run **SmellCoach: Set API Key** from the Command Palette.
  Set `smellCoach.model.name` to a model available to your account and
  `smellCoach.model.baseUrl` to your provider's OpenAI-compatible endpoint if
  it differs from `https://api.openai.com/v1`. Hosted requests send relevant
  code excerpts to the configured provider.

## Develop

From the extension repository, use Node.js 22 and Python 3:

```bash
npm ci
npm run fixture
npm run fixture:workspace
```

Open the repository in VS Code and start **Run Extension (fixture)** from
**Run and Debug**. VS Code builds and watches the extension and opens the sample
workspace in an Extension Development Host. The fixture supplies prepared
responses, so it requires no model or API key.

To build once, run `npm run bundle`. To run the unit and extension-host tests
after setting up the fixture, run `npm test`.

## Package a VSIX

From the extension repository with Node.js 22:

```bash
npm ci
npx vsce package --allow-missing-repository
```

Packaging runs the production build and creates `smell-coach-0.0.1.vsix` in
the repository root. Install it using the VS Code command above.

## Licence

MIT. See the LICENSE file in the [source repository](https://github.com/ss8650/smell-coach).
