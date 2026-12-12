# Edge-Case Fixtures (Sintéticas)

Ficheiros sintéticos para validar resiliência do `@academic-os/domain` perante:
- Pesos inválidos (`> 100%`)
- Dados incompletos (avaliação sem `peso`, sessão sem `tipo` nem prefixo reconhecível)
- Frontmatter YAML malformado (sem fecho `---`)
- Referências a unidades curriculares inexistentes
- Soma de pesos superior a 100%
