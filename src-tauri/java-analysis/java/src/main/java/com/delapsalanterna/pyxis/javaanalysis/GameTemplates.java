package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonObject;
import java.util.*;
import org.eclipse.jdt.core.dom.*;
import org.eclipse.jdt.core.formatter.CodeFormatter;
import org.eclipse.jface.text.Document;

/** Only the choice of extension point is fixed. Bind methods in the selected project. */
final class GameTemplates {
  private record Template(String type, String... hooks) {}

  private static final Map<String, Template> choices =
      Map.of(
          "modPlugin", new Template("BaseModPlugin", "onApplicationLoad"),
          "hullmod", new Template("combat.BaseHullMod", "applyEffectsBeforeShipCreation"),
          "system", new Template("impl.combat.BaseShipSystemScript", "apply", "unapply"),
          "weapon", new Template("combat.EveryFrameWeaponEffectPlugin"),
          "beam", new Template("combat.BeamEffectPlugin"),
          "onHit", new Template("combat.OnHitEffectPlugin"),
          "onFire", new Template("combat.OnFireEffectPlugin"),
          "combat", new Template("combat.BaseEveryFrameCombatPlugin", "init", "advance"),
          "campaign", new Template("campaign.BaseCampaignEventListener", "reportBattleOccurred"),
          "systemAI", new Template("combat.ShipSystemAIScript"));

  private static Protocol.Failure unavailable(String detail) {
    return new Protocol.Failure("engine.template_unavailable", detail, null, null);
  }

  static JsonObject query(AnalysisProject project, Protocol.Request request, JsonObject result)
      throws Exception {
    var template = choices.get(request.name());
    String name = request.query();
    if (template == null
        || name == null
        || Arrays.stream(name.split("\\.", -1))
            .anyMatch(part -> !SourceChecks.identifier(project, part)))
      throw unavailable("Invalid Java script template or type name");
    String qualified = "com.fs.starfarer.api." + template.type();
    ITypeBinding base = JavaBrowse.resolve(project, qualified);
    if (base == null
        || base.isFromSource()
        || !Modifier.isPublic(base.getModifiers())
        || Modifier.isFinal(base.getModifiers()))
      throw unavailable("Required game API unavailable: " + qualified);
    if (project.activeRoots.isEmpty()) throw unavailable("No active Java source root");
    String unit =
        project
            .resource
            .getFolder("source" + project.activeRoots.get(0))
            .getFullPath()
            .append(name.replace('.', '/') + ".java")
            .toString();
    String simple = name.substring(name.lastIndexOf('.') + 1);
    String pkg =
        name.equals(simple) ? "" : "package " + name.substring(0, name.lastIndexOf('.')) + ";\n\n";
    String header =
        "public class "
            + simple
            + (base.isInterface() ? " implements " : " extends ")
            + qualified
            + " {\n";
    var members = new ArrayList<String>();
    if (request.name().equals("campaign"))
      members.add("public " + simple + "(boolean permaRegister) { super(permaRegister); }");
    for (String hook : template.hooks()) {
      var methods =
          Arrays.stream(base.getDeclaredMethods())
              .filter(
                  m ->
                      m.getName().equals(hook)
                          && !m.isSynthetic()
                          && Modifier.isPublic(m.getModifiers())
                          && !Modifier.isStatic(m.getModifiers())
                          && !Modifier.isFinal(m.getModifiers()))
              .toList();
      if (methods.size() != 1)
        throw unavailable("Expected one overridable method: " + qualified + "." + hook);
      members.add(SourceGeneration.stub(project, methods.get(0)));
    }
    String skeleton = pkg + header + String.join("\n\n", members) + "\n}\n";
    var parsed = SourceChecks.parseUnit(project, unit, skeleton);
    var current = ((TypeDeclaration) parsed.types().get(0)).resolveBinding();
    if (current == null || current.isRecovered()) throw unavailable("Cannot bind " + name);
    members.addAll(SourceGeneration.implementations(current, project));
    String raw = imports(project, pkg, simple, header + String.join("\n\n", members) + "\n}\n");
    var change =
        SourceFormat.formatter(project, request)
            .format(CodeFormatter.K_COMPILATION_UNIT, raw, 0, raw.length(), 0, "\n");
    if (change == null) throw unavailable("Cannot format " + name);
    var output = new Document(raw);
    change.apply(output);
    String source = output.get();
    var verified = SourceChecks.parseUnit(project, unit, source);
    for (var issue : verified.getProblems())
      if (issue.isError()) throw unavailable(issue.getMessage());
    result.addProperty("template", source);
    result.addProperty("total", 1);
    result.add(
        "entries",
        Protocol.JSON.toJsonTree(
            List.of(JavaBrowse.typeRow(base, base.getJavaElement().getPath().toOSString()))));
    return result;
  }

  // Shorten only type nodes, retaining full qualification for collisions with the class or another
  // import.
  private static String imports(AnalysisProject project, String pkg, String simple, String text) {
    ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
    parser.setCompilerOptions(project.javaProject.getOptions(true));
    parser.setSource(text.toCharArray());
    var names = new ArrayList<QualifiedName>();
    var bySimple = new TreeMap<String, Set<String>>();
    parser
        .createAST(null)
        .accept(
            new ASTVisitor() {
              @Override
              public boolean visit(SimpleType node) {
                if (node.getName() instanceof QualifiedName qualified) {
                  String key = qualified.getName().getIdentifier();
                  if (!key.equals(simple)) {
                    bySimple
                        .computeIfAbsent(key, ignored -> new HashSet<>())
                        .add(qualified.getFullyQualifiedName());
                    names.add(qualified);
                  }
                }
                return false;
              }
            });
    var imports = new TreeSet<String>();
    var body = new StringBuilder(text);
    Collections.reverse(names);
    for (var name : names) {
      String local = name.getName().getIdentifier();
      if (bySimple.get(local).size() != 1) continue;
      imports.add(name.getFullyQualifiedName());
      body.replace(name.getStartPosition(), name.getStartPosition() + name.getLength(), local);
    }
    var source = new StringBuilder(pkg);
    for (var path : imports) source.append("import ").append(path).append(";\n");
    if (!imports.isEmpty()) source.append('\n');
    return source.append(body).toString();
  }

  private GameTemplates() {}
}
