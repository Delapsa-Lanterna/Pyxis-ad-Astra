package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonObject;
import java.nio.file.*;
import java.util.*;
import org.eclipse.jdt.core.dom.*;

/** Move one top-level source within its own source root and plan the bound imports and users. */
final class SourceMove {
  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      Map<String, String> moves,
      JsonObject result,
      List<String> conflicts)
      throws Exception {
    String destination = request.name();
    if (destination == null
        || Arrays.stream(destination.split("\\.", -1))
            .anyMatch(part -> !SourceChecks.identifier(project, part))) {
      conflicts.add("move_package_name");
      return;
    }
    CompilationUnit unit = project.asts.get(file);
    Path original = Path.of(file);
    if (unit.types().size() != 1
        || !(unit.types().get(0) instanceof AbstractTypeDeclaration declaration)
        || declaration.resolveBinding() == null
        || !original
            .getFileName()
            .toString()
            .equals(declaration.getName().getIdentifier() + ".java")) {
      conflicts.add("move_top_level");
      return;
    }
    var type = declaration.resolveBinding();
    String oldPackage = type.getPackage().getName(), nextName = destination + "." + type.getName();
    if (oldPackage.equals(destination)) {
      conflicts.add("move_same_package");
      return;
    }
    Path root = project.roots.get(project.rootIndexFor(project.resources.get(file)));
    Path parent = root;
    for (String part : destination.split("\\.")) {
      parent = parent.resolve(part);
      if (!Files.isDirectory(parent, LinkOption.NOFOLLOW_LINKS)
          || !parent.toRealPath().toString().equals(parent.toString())) {
        conflicts.add("move_package_path");
        return;
      }
    }
    Path target = parent.resolve(original.getFileName());
    if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)
        || project.copies.containsKey(target.toString())
        || project.javaProject.findType(nextName, project.owner) != null) {
      conflicts.add("type_file_collision");
      return;
    }
    moves.put(file, target.toString());
    for (var item : project.asts.entrySet()) {
      String path = item.getKey();
      String text = project.copies.get(path).getSource();
      var ast = item.getValue();
      boolean moving = file.equals(path);
      List<Protocol.TextEdit> changes = new ArrayList<>();
      var pkg = ast.getPackage();
      String current = pkg == null ? "" : pkg.getName().getFullyQualifiedName();
      if (moving && pkg != null) changes.add(replace(pkg.getName(), destination));
      Set<String> explicit = new HashSet<>(), imports = new TreeSet<>();
      for (Object raw : ast.imports()) {
        ImportDeclaration existing = (ImportDeclaration) raw;
        String name = existing.getName().getFullyQualifiedName();
        if (!existing.isStatic()) {
          explicit.add(name + (existing.isOnDemand() ? ".*" : ""));
          if (name.equals(type.getQualifiedName())) explicit.add(nextName);
        }
      }
      ast.accept(
          new ASTVisitor(true) {
            @Override
            public boolean visit(SimpleName node) {
              if (node.isDeclaration() || !(node.resolveBinding() instanceof ITypeBinding resolved))
                return true;
              ITypeBinding ref = resolved.getTypeDeclaration();
              boolean moved = ref.getKey().equals(type.getKey());
              if (node.getParent() instanceof QualifiedName qualified
                  && qualified.getName() == node) {
                if (moved && qualified.getFullyQualifiedName().equals(type.getQualifiedName()))
                  changes.add(replace(qualified.getQualifier(), destination));
                return true;
              }
              if (AstFacts.ancestor(node, ImportDeclaration.class) != null) return true;
              if (moved) {
                if (!moving
                    && !current.equals(destination)
                    && !explicit.contains(destination + ".*")) imports.add(nextName);
              } else if (moving
                  && ref.isTopLevel()
                  && ref.getPackage() != null
                  && ref.getPackage().getName().equals(oldPackage)
                  && !oldPackage.isEmpty()
                  && !explicit.contains(oldPackage + ".*")) {
                imports.add(ref.getQualifiedName());
              }
              return true;
            }
          });
      imports.removeAll(explicit);
      if (!imports.isEmpty() || moving && pkg == null) {
        var spot = SourceImports.insertion(text, project.language);
        String nl = SourceFormat.newline(text);
        String inserted = moving && pkg == null ? "package " + destination + ";" + nl + nl : "";
        if (!imports.isEmpty())
          inserted +=
              spot.before()
                  + imports.stream()
                      .map(name -> "import " + name + ";")
                      .collect(java.util.stream.Collectors.joining(nl))
                  + spot.after();
        changes.add(new Protocol.TextEdit(spot.at(), spot.at(), inserted));
      }
      if (!changes.isEmpty()) edits.put(path, changes);
    }
    var after = SourceChecks.rebind(project, edits, project.asts.keySet(), moves, destination);
    for (var item : after.entrySet()) {
      var before = project.asts.get(item.getKey());
      if (SourceChecks.newErrors(before, item.getValue())) {
        conflicts.add("move_visibility");
        return;
      }
      String raw = project.copies.get(item.getKey()).getSource();
      if (edits.containsKey(item.getKey())
          && !SourceChecks.sameComments(
              before, raw, item.getValue(), EditorQueries.apply(raw, edits.get(item.getKey())))) {
        conflicts.add("edit_comments_changed");
        return;
      }
      if (!SourceChecks.sameTypeBindings(before, item.getValue(), type.getBinaryName(), nextName)) {
        conflicts.add("move_binding");
        return;
      }
    }
    SourceRefactor.reportTypes(result, type);
  }

  private static Protocol.TextEdit replace(ASTNode node, String text) {
    return new Protocol.TextEdit(
        node.getStartPosition(), node.getStartPosition() + node.getLength(), text);
  }

  private SourceMove() {}
}
