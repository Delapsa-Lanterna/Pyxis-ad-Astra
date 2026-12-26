package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.*;
import java.util.*;
import org.eclipse.jdt.core.dom.*;

/**
 * Resolve only the requested edge of a symbol. Locations stay in the owning version's coordinates.
 */
final class EditorRelations {
  private final AnalysisProject project;
  private final String purpose;
  private final JsonArray locations = new JsonArray();
  private final Map<String, String> sources = new HashMap<>();
  private final Set<String> seen = new HashSet<>();
  private BinarySources.Document snapshot;

  EditorRelations(AnalysisProject project, String purpose) {
    this.project = project;
    this.purpose = purpose;
  }

  private String source(String file) throws Exception {
    String text = sources.get(file);
    if (text == null) {
      text =
          project.copies.containsKey(file)
              ? project.copies.get(file).getSource()
              : project.binaries.documents.get(file).text();
      sources.put(file, text);
    }
    return text;
  }

  static String role(ASTNode node) {
    if (node instanceof SimpleName name && name.isDeclaration()) return "declaration";
    if (AstFacts.ancestor(node, ImportDeclaration.class) != null) return "import";
    ASTNode parent = node.getParent();
    if (parent instanceof MethodInvocation call && call.getName() == node
        || parent instanceof SuperMethodInvocation inherited && inherited.getName() == node
        || parent instanceof MethodReference) return "call";
    if (node instanceof SimpleName name && AstFacts.qualified(name)) {
      node = parent;
      parent = node.getParent();
    }
    if (parent instanceof Assignment assignment && assignment.getLeftHandSide() == node)
      return assignment.getOperator() == Assignment.Operator.ASSIGN ? "write" : "update";
    if (parent instanceof PostfixExpression
        || parent instanceof PrefixExpression prefix
            && (prefix.getOperator() == PrefixExpression.Operator.DECREMENT
                || prefix.getOperator() == PrefixExpression.Operator.INCREMENT)) return "update";
    if (parent instanceof Type) return "type";
    return "read";
  }

  private void add(JsonObject location, String relation, String label) throws Exception {
    if (location == null) return;
    String file = location.get("file").getAsString();
    var range = location.getAsJsonObject("range");
    int start = range.get("start").getAsInt(), end = range.get("end").getAsInt();
    if (!seen.add(file + "\n" + start + "-" + end)) return;
    var binary =
        snapshot != null && snapshot.file().equals(file)
            ? snapshot
            : project.binaries.documents.get(file);
    CompilationUnit unit =
        binary == null ? project.asts.get(file) : project.binaries.unit(project, binary);
    ASTNode node = NodeFinder.perform(unit, start, end - start);
    if (node == null) return;
    String role = relation == null ? role(node) : relation;
    if (purpose.equals("callers") && !role.equals("call")) return;
    int line = unit.getLineNumber(start);
    location.addProperty("line", line);
    location.addProperty("column", unit.getColumnNumber(start) + 1);
    location.addProperty("role", role);
    if (!purpose.equals("occurrences")) {
      var type = AstFacts.ancestor(node, AbstractTypeDeclaration.class);
      var method = AstFacts.ancestor(node, MethodDeclaration.class);
      String context = type == null ? "" : type.getName().getIdentifier();
      if (method != null)
        context += (context.isEmpty() ? "" : ".") + method.getName().getIdentifier();
      location.addProperty("context", label == null ? context : label);
      String text = source(file);
      int begin = Math.max(0, start - 80);
      int limit = Math.min(text.length(), start + 160);
      if (purpose.equals("peek")) {
        var declaration = AstFacts.ancestor(node, BodyDeclaration.class);
        if (declaration != null) {
          begin = Math.max(0, declaration.getStartPosition());
          limit = Math.min(begin + 2400, begin + declaration.getLength());
          if (limit <= start) {
            begin = Math.max(0, start - 200);
            limit = Math.min(text.length(), start + 2000);
          }
        }
      } else {
        int column = unit.getColumnNumber(start);
        if (column >= 0) begin = Math.max(begin, start - column);
        int next = unit.getPosition(line + 1, 0);
        if (next >= 0) limit = Math.min(limit, next);
      }
      location.addProperty("sample", text.substring(begin, limit).strip());
      if (binary != null) location.addProperty("origin", binary.origin());
    }
    locations.add(location);
  }

  private void declaration(IBinding binding, String relation, String label) throws Exception {
    String key = AstFacts.declaration(binding).getKey();
    JsonObject target = project.impact.declaration(key);
    if (target == null) target = project.binaries.declaration(project, binding);
    add(target, relation, label);
  }

  private void calls(IBinding binding) throws Exception {
    JsonObject declaration = project.impact.declaration(AstFacts.declaration(binding).getKey());
    if (declaration == null) return;
    String file = declaration.get("file").getAsString();
    var unit = project.asts.get(file);
    var method = unit.findDeclaringNode(AstFacts.declaration(binding).getKey());
    if (!(method instanceof MethodDeclaration owner) || owner.getBody() == null) return;
    List<ASTNode> calls = new ArrayList<>();
    owner
        .getBody()
        .accept(
            new ASTVisitor() {
              @Override
              public boolean visit(AnonymousClassDeclaration anonymous) {
                return false;
              }

              @Override
              public boolean visit(MethodDeclaration nested) {
                return false;
              }

              @Override
              public void preVisit(ASTNode node) {
                if (AstFacts.callGroup(node) != null) calls.add(node);
              }
            });
    for (var call : calls) {
      if (!(AstFacts.binding(call) instanceof IMethodBinding target) || target.isRecovered())
        continue;
      ASTNode name =
          call instanceof MethodInvocation invoke
              ? invoke.getName()
              : call instanceof SuperMethodInvocation inherited
                  ? inherited.getName()
                  : call instanceof ClassInstanceCreation creation ? creation.getType() : call;
      add(
          AstFacts.object(
              "file", file, "version", project.versions.get(file), "range", AstFacts.range(name)),
          "call",
          signature(target));
    }
  }

  static String signature(IMethodBinding method) {
    return method.getDeclaringClass().getQualifiedName()
        + "."
        + method.getName()
        + "("
        + String.join(
            ", ", Arrays.stream(method.getParameterTypes()).map(ITypeBinding::getName).toList())
        + ")";
  }

  private void hierarchy(IBinding binding) throws Exception {
    var method = binding instanceof IMethodBinding m ? m : null;
    var type =
        method != null ? method.getDeclaringClass() : binding instanceof ITypeBinding t ? t : null;
    if (type == null) return;
    if (purpose.equals("supertypes")) {
      for (var parent : AstFacts.ancestors(type)) {
        if (method == null) declaration(parent, "supertype", parent.getQualifiedName());
        else
          for (var candidate : parent.getDeclaredMethods())
            if (method.overrides(candidate))
              declaration(candidate, "overrides", signature(candidate));
      }
      return;
    }
    String key = AstFacts.declaration(binding).getKey();
    for (String file : new TreeSet<>(project.asts.keySet())) {
      var unit = project.asts.get(file);
      var nodes = new ArrayList<SimpleName>();
      unit.accept(
          new ASTVisitor() {
            @Override
            public void preVisit(ASTNode node) {
              if (method == null && node instanceof AbstractTypeDeclaration found)
                nodes.add(found.getName());
              if (method != null
                  && node instanceof MethodDeclaration found
                  && found.getName().getIdentifier().equals(method.getName()))
                nodes.add(found.getName());
            }
          });
      for (var node : nodes) {
        var candidate = node.resolveBinding();
        if (candidate == null || candidate.isRecovered() || candidate.getKey().equals(key))
          continue;
        if (purpose.equals("implementations") && Modifier.isAbstract(candidate.getModifiers()))
          continue;
        if (candidate instanceof ITypeBinding child
            && AstFacts.ancestors(child).stream()
                .anyMatch(parent -> parent.getTypeDeclaration().getKey().equals(key)))
          declaration(child, "subtype", child.getQualifiedName());
        if (candidate instanceof IMethodBinding implementation
            && AstFacts.ancestors(implementation.getDeclaringClass()).stream()
                .flatMap(parent -> Arrays.stream(parent.getDeclaredMethods()))
                .anyMatch(
                    base ->
                        base.getMethodDeclaration().getKey().equals(key)
                            && implementation.overrides(base)))
          declaration(implementation, "implementation", signature(implementation));
      }
    }
  }

  private void documentation(String file, CompilationUnit ast, String key, JsonObject result)
      throws Exception {
    var node = ast.findDeclaringNode(key);
    var declaration = AstFacts.ancestor(node, BodyDeclaration.class);
    if (declaration == null
        || declaration.getJavadoc() == null
        || declaration.getJavadoc().getLength() < 5) return;
    var comment = declaration.getJavadoc();
    String text = source(file);
    int start = comment.getStartPosition();
    String doc =
        text.substring(start + 3, start + comment.getLength() - 2)
            .replaceAll("(?m)^\\s*\\* ?", "")
            .strip();
    if (!doc.isEmpty())
      result.addProperty("documentation", doc.substring(0, Math.min(doc.length(), 2400)));
  }

  void game(
      JsonObject result,
      String file,
      BinarySources.Document binary,
      CompilationUnit unit,
      JsonObject item)
      throws Exception {
    JsonArray current = new JsonArray();
    current.add(item);
    result.add("gameArguments", current);
    if (!purpose.equals("references") && !purpose.equals("occurrences")
        || item.get("value").getAsString().isEmpty()) return;
    if (binary != null) {
      snapshot = binary;
      sources.put(file, binary.text());
      gameLocations(item, file, 1L, GameArguments.collect(unit));
    }
    var paths =
        purpose.equals("occurrences")
            ? (binary == null ? List.of(file) : List.<String>of())
            : new TreeSet<>(project.asts.keySet());
    for (String path : paths)
      gameLocations(
          item,
          path,
          project.versions.get(path),
          project.summaries.get(path).getAsJsonArray("gameArguments"));
    result.add("locations", locations);
  }

  private void gameLocations(JsonObject selected, String path, long version, JsonArray arguments)
      throws Exception {
    for (var entry : arguments) {
      JsonObject other = entry.getAsJsonObject();
      if (selected.get("target").equals(other.get("target"))
          && selected.get("value").equals(other.get("value")))
        add(
            AstFacts.object("file", path, "version", version, "range", other.get("range")),
            "read",
            null);
    }
  }

  void populate(
      JsonObject result,
      String file,
      BinarySources.Document binary,
      CompilationUnit unit,
      IBinding binding,
      String key)
      throws Exception {
    if (binary != null) {
      snapshot = binary;
      sources.put(binary.file(), binary.text());
    }
    result.addProperty("referenceCount", project.impact.references(key));
    JsonObject declaration = project.impact.declaration(key);
    if (declaration != null) result.addProperty("origin", declaration.get("file").getAsString());
    switch (purpose) {
      case "declaration", "peek" -> {
        if (declaration == null && binary != null)
          declaration = BinarySources.location(binary, unit, key);
        if (declaration == null) declaration = project.binaries.declaration(project, binding);
        add(declaration, "declaration", null);
      }
      case "hover" -> {
        if (declaration != null) {
          String target = declaration.get("file").getAsString();
          documentation(target, project.asts.get(target), key, result);
        } else if (binary != null && unit.findDeclaringNode(key) != null)
          documentation(file, unit, key, result);
        else {
          var source = project.binaries.attached(project, binding);
          if (source != null) {
            var ast = project.binaries.unit(project, source);
            if (ast.findDeclaringNode(key) != null) {
              result.addProperty("origin", source.origin());
              sources.put(source.file(), source.text());
              documentation(source.file(), ast, key, result);
            }
          }
        }
      }
      case "callees" -> {
        if (binding != null) calls(binding);
      }
      case "implementations", "supertypes", "subtypes" -> {
        if (binding != null) hierarchy(binding);
      }
      case "occurrences", "references", "callers" -> {
        // Game configurations name nested types with '$'. Only a type reference has that identity.
        if (purpose.equals("references")
            && binding instanceof ITypeBinding type
            && !type.isRecovered()
            && (type.isClass() || type.isInterface() || type.isEnum() || type.isRecord())) {
          result.addProperty("binaryName", type.getTypeDeclaration().getBinaryName());
        }
        if (binary != null) {
          var names = new ArrayList<SimpleName>();
          unit.accept(
              new ASTVisitor() {
                @Override
                public boolean visit(SimpleName name) {
                  if (!purpose.equals("occurrences") && name.isDeclaration()) return true;
                  IBinding target = name.resolveBinding();
                  if (target != null && key.equals(AstFacts.declaration(target).getKey()))
                    names.add(name);
                  return true;
                }
              });
          for (var name : names)
            add(
                AstFacts.object("file", file, "version", 1, "range", AstFacts.range(name)),
                null,
                null);
        }
        var byFile = project.impact.references.get(key);
        if (byFile != null) {
          for (var entry : byFile.entrySet()) {
            if (purpose.equals("occurrences") && !entry.getKey().equals(file)) continue;
            for (var location : entry.getValue()) {
              if (!purpose.equals("occurrences") && location.declaration()) continue;
              add(location.json(), null, null);
            }
          }
        }
      }
      default -> throw new IllegalArgumentException("Unknown editor query purpose");
    }
    if (!purpose.equals("hover")) result.add("locations", locations);
  }
}
