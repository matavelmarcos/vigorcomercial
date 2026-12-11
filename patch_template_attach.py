# Junta o botão "Adicionar a imagem a este modelo" (modelos criados no site da Meta).
# Corra na pasta do projeto: python3 patch_template_attach.py
# Só altera ficheiros se TODAS as âncoras forem encontradas exatamente uma vez.
# Guarda cópias em ~/templateImages.ts.bak e ~/TemplateManager.tsx.bak

import os
import re
import shutil
import sys

SERVER = "templateImages.ts"
MANAGER = "src/components/TemplateManager.tsx"
COMPONENT = "src/components/AttachTemplateImage.tsx"

for path in (SERVER, MANAGER, COMPONENT):
    if not os.path.exists(path):
        sys.exit(f"ERRO: não encontro {path}. Corra o script na pasta do projeto e copie primeiro o AttachTemplateImage.tsx.")

with open(SERVER, encoding="utf8") as f:
    server = f.read()
with open(MANAGER, encoding="utf8") as f:
    manager = f.read()

if "/api/template-images/attach" in server or "AttachTemplateImage" in manager:
    sys.exit("Já aplicado. Nada foi alterado.")


def once(text: str, old: str, new: str, label: str) -> str:
    count = text.count(old)
    if count != 1:
        sys.exit(f"ERRO ({label}): esperava encontrar exatamente 1 vez {old!r}, mas encontrei {count}. Nada foi alterado.")
    return text.replace(old, new)


# 1) servidor: nova rota, dentro de registerTemplateImageRoutes, antes de fechar a função
server = once(
    server,
    '  });\n}\n\n// ---------- Imagens de campanhas de e-mail ----------\n',
    '''  });

  // Liga uma imagem a um modelo que já existe na Meta (por exemplo criado no site da Meta).
  app.post("/api/template-images/attach", (req: Request, res: Response) => {
    const body = (req.body || {}) as { name?: unknown; imageId?: unknown };
    const name = typeof body.name === "string" ? body.name : "";
    const imageId = typeof body.imageId === "string" ? body.imageId : "";
    if (!NAME_PATTERN.test(name)) {
      res.status(400).json({ error: "Nome de modelo inválido." });
      return;
    }
    const image = readPendingImage(deps.dir, imageId);
    if (!image) {
      res.status(400).json({ error: "A imagem expirou ou não é válida. Escolha-a outra vez." });
      return;
    }
    try {
      const previous = readIndex(deps.dir)[name];
      saveTemplateImage(deps.dir, name, image);
      removePendingImage(deps.dir, imageId);
      if (previous && path.basename(previous.file) !== `${name}.${image.ext}`) {
        try {
          fs.unlinkSync(path.join(imagesDir(deps.dir), path.basename(previous.file)));
        } catch {
          // O ficheiro antigo já não existia.
        }
      }
      res.status(201).json({ message: "Imagem guardada para o modelo." });
    } catch {
      res.status(500).json({ error: "Não foi possível guardar a imagem." });
    }
  });
}

// ---------- Imagens de campanhas de e-mail ----------
''',
    "templateImages.ts",
)

# 2) ecrã: import depois do último import
imports = list(re.finditer(r"^import[^;]*;\n", manager, flags=re.MULTILINE))
if not imports:
    sys.exit("ERRO: não encontrei imports no TemplateManager.tsx. Nada foi alterado.")
end = imports[-1].end()
manager = manager[:end] + 'import { AttachTemplateImage } from "./AttachTemplateImage";\n' + manager[end:]

# 3) ecrã: o botão aparece por cima do aviso vermelho, na mesma condição
cond = '        {selected && selected.headerFormat === "IMAGE" && !selected.hasImage && (\n'
manager = once(
    manager,
    cond,
    cond
    + "          <AttachTemplateImage\n"
    + "            templateName={selected.name}\n"
    + "            token={token}\n"
    + "            onUnauthorized={() => unauthorizedRef.current()}\n"
    + "          />\n"
    + "        )}\n"
    + cond,
    "TemplateManager.tsx",
)

shutil.copyfile(SERVER, os.path.expanduser("~/templateImages.ts.bak"))
shutil.copyfile(MANAGER, os.path.expanduser("~/TemplateManager.tsx.bak"))
with open(SERVER, "w", encoding="utf8") as f:
    f.write(server)
with open(MANAGER, "w", encoding="utf8") as f:
    f.write(manager)
print("OK: templateImages.ts e TemplateManager.tsx atualizados. Cópias do original na pasta pessoal (~).")

