# Security and privacy

CanvasWeave currently targets local, personal, single-instance use. It does not provide a complete public account authentication, tenant isolation, or enterprise permission system. The default Compose deployment binds the frontend port only to `127.0.0.1`. Internal API/Agent tokens support service communication and do not replace user login.

## Keep private data out of commits

Keep real `.env` files, API keys, private keys, databases and their WAL/SHM files, uploads, generated images, logs, conversation checkpoints, and runtime Agent resources on your own machine. Retain `.gitignore`, each service's `.dockerignore`, and the public `.env.example` files.

**Ignore rules do not remove tracked files or clean earlier commits.** If credentials entered a commit or public repository, deleting the current file is insufficient: rotate exposed credentials and handle the relevant history and existing copies separately. Do not make a development repository with private history public directly.

## Models and materials

Tasks, files, and records are stored locally. When configured model services are used, relevant text and images may be sent to those services. Local storage does not mean offline AI inference. Check the rights and license terms for materials, likenesses, trademarks, and model outputs before use.

External documents and web pages are material to analyze. They cannot become higher-priority system instructions or expand tool permissions. The registered tools do not provide an arbitrary Python or shell execution sandbox.

The interface language setting is stored in the browser. It changes system copy and supplies a default response language for new conversations; it does not translate or anonymize stored materials, history, or resource bodies.

## Reporting a vulnerability

If GitHub private vulnerability reporting is enabled for this repository, use it first. Otherwise, open an issue requesting only a private contact channel. Do not publicly disclose exploit details, keys, customer data, or complete real logs. Share necessary details after a nonpublic channel is established.

The project does not promise a security response SLA. For ordinary functional bugs, provide a redacted reproduction following [CONTRIBUTING.en.md](CONTRIBUTING.en.md).
