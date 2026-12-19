# CallTela — atualizações automáticas

Este repositório guarda só os arquivos da atualização automática do
CallTela: `update.json` (versão, notas e SHA256) e o patch
`calltela-<versão>-app.asar.b64` (o programa já compilado, em base64).
Não há código-fonte aqui; o código fica em repositório privado.

Ao abrir, o CallTela lê o `update.json`, avisa se houver versão nova,
baixa o patch, confere o SHA256 e reinicia atualizado.
