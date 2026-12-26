package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonObject;
import java.util.*;
import org.eclipse.jdt.core.dom.*;

/** Reorder an existing parameter list on its declaration and precisely bound source calls. */
final class SourceSignature {
  static IMethodBinding selected(ASTNode node) {
    IBinding binding = AstFacts.binding(node);
    if (!(binding instanceof IMethodBinding method)
        || method.isRecovered()
        || method.isConstructor()) return null;
    return method.getMethodDeclaration();
  }

  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      JsonObject result,
      List<String> conflicts)
      throws Exception {
    var method = selected(NodeFinder.perform(project.asts.get(file), request.offset(), 0));
    if (method == null
        || method.isVarargs()
        || method.getParameterTypes().length < 2
        || !method.getDeclaringClass().isFromSource()
        || Modifier.isNative(method.getModifiers())
        || Modifier.isAbstract(method.getModifiers())) {
      conflicts.add("signature_target");
      return;
    }
    var key = method.getKey();
    MethodDeclaration declared = null;
    for (var unit : project.asts.values())
      if (unit.findDeclaringNode(key) instanceof MethodDeclaration d) {
        declared = d;
        break;
      }
    if (declared == null) {
      conflicts.add("signature_target");
      return;
    }
    if (SourceGeneration.overrides(declared)) {
      conflicts.add("signature_override");
      return;
    }
    List<String> names = new ArrayList<>();
    for (Object parameter : declared.parameters()) {
      var p = (SingleVariableDeclaration) parameter;
      names.add(
          p.getName().getIdentifier() + " · " + p.getType() + "[]".repeat(p.getExtraDimensions()));
    }
    String raw = request.choices() == null ? null : request.choices().get("order");
    if (raw == null) {
      result.add("parameters", Protocol.JSON.toJsonTree(names));
      return;
    }
    int count = names.size();
    List<Integer> order = new ArrayList<>();
    for (var part : raw.split(",", -1)) {
      int index = part.matches("[0-9]{1,3}") ? Integer.parseInt(part) : -1;
      if (index < 0 || index >= count || order.contains(index)) {
        conflicts.add("signature_order");
        return;
      }
      order.add(index);
    }
    if (order.size() != count) {
      conflicts.add("signature_order");
      return;
    }
    if (order.equals(java.util.stream.IntStream.range(0, count).boxed().toList())) return;
    Set<String> inspected = new LinkedHashSet<>();
    for (var entry : project.asts.entrySet()) {
      String path = entry.getKey();
      String source = project.copies.get(path).getSource();
      if (!source.contains(method.getName()) && !source.contains("\\u")) continue;
      inspected.add(path);
      List<Protocol.TextEdit> ranges = new ArrayList<>();
      entry
          .getValue()
          .accept(
              new ASTVisitor(true) {
                @Override
                public void preVisit(ASTNode node) {
                  if (!conflicts.isEmpty()) return;
                  if (!(node instanceof MethodDeclaration
                      || node instanceof MethodRef
                      || AstFacts.callGroup(node) != null)) return;
                  var resolved =
                      node instanceof MethodRef ref ? ref.resolveBinding() : AstFacts.binding(node);
                  if (!(resolved instanceof IMethodBinding candidate)) return;
                  if (node instanceof MethodDeclaration && candidate.overrides(method)) {
                    conflicts.add("signature_override");
                    return;
                  }
                  if (!candidate.getMethodDeclaration().getKey().equals(key)) return;
                  if (node instanceof MethodReference) {
                    conflicts.add("signature_reference");
                    return;
                  }
                  List<?> parts =
                      node instanceof MethodDeclaration d
                          ? d.parameters()
                          : node instanceof MethodRef ref
                              ? ref.parameters()
                              : AstFacts.arguments(node);
                  if (parts.size() != count) {
                    conflicts.add("signature_target");
                    return;
                  }
                  int first = 0, last = count - 1;
                  while (order.get(first) == first) first++;
                  while (order.get(last) == last) last--;
                  if (!(node instanceof MethodDeclaration || node instanceof MethodRef))
                    for (int i = first; i <= last; i++)
                      if (!stable((Expression) parts.get(i))) {
                        conflicts.add("signature_effect");
                        return;
                      }
                  int left =
                      node instanceof MethodDeclaration d
                          ? d.getName().getStartPosition()
                          : node instanceof MethodInvocation m
                              ? m.getName().getStartPosition()
                              : node.getStartPosition();
                  int right =
                      node instanceof MethodDeclaration d && d.getBody() != null
                          ? d.getBody().getStartPosition()
                          : end(node);
                  for (Object item : entry.getValue().getCommentList()) {
                    var c = (Comment) item;
                    if (c.getStartPosition() >= left && end(c) <= right) {
                      conflicts.add("signature_comments");
                      return;
                    }
                  }
                  for (int i = 0; i < count; i++) {
                    if (i == order.get(i)) continue;
                    var a = (ASTNode) parts.get(i);
                    var b = (ASTNode) parts.get(order.get(i));
                    ranges.add(
                        new Protocol.TextEdit(
                            a.getStartPosition(),
                            end(a),
                            source.substring(b.getStartPosition(), end(b))));
                  }
                }
              });
      if (!conflicts.isEmpty()) return;
      if (!ranges.isEmpty()) edits.put(path, ranges);
    }
    var preview = SourceChecks.rebind(project, edits, inspected);
    for (var entry : preview.entrySet()) {
      CompilationUnit before = project.asts.get(entry.getKey()), after = entry.getValue();
      if (SourceChecks.newErrors(before, after)) {
        conflicts.add("edit_compilation_changed");
        return;
      }
      if (!overrides(before, method.getName()).equals(overrides(after, method.getName()))) {
        conflicts.add("signature_override");
        return;
      }
      var expected = SourceChecks.calls(before, Set.of(key), method.getName(), order);
      if (!expected.equals(SourceChecks.calls(after, Set.of(), null, List.of()))) {
        conflicts.add("method_binding_changed");
        return;
      }
    }
  }

  // A new override is legal Java but can silently change virtual dispatch even without callers
  // here.
  private static Set<String> overrides(CompilationUnit unit, String name) {
    Set<String> matches = new HashSet<>();
    unit.accept(
        new ASTVisitor() {
          @Override
          public boolean visit(MethodDeclaration declaration) {
            if (!declaration.getName().getIdentifier().equals(name)) return true;
            var binding = declaration.resolveBinding();
            if (binding != null)
              for (var parent : AstFacts.ancestors(binding.getDeclaringClass()))
                for (var inherited : parent.getDeclaredMethods())
                  if (binding.overrides(inherited))
                    matches.add(binding.getKey() + " -> " + inherited.getKey());
            return true;
          }
        });
    return matches;
  }

  private static int end(ASTNode node) {
    return node.getStartPosition() + node.getLength();
  }

  private static boolean stable(Expression e) {
    if (e.resolveBoxing() || e.resolveUnboxing()) return false;
    if (e instanceof ParenthesizedExpression p) return stable(p.getExpression());
    return e instanceof NullLiteral
        || e instanceof ThisExpression
        || e instanceof TypeLiteral
        || e.resolveConstantExpressionValue() != null
        || e instanceof SimpleName name
            && name.resolveBinding() instanceof IVariableBinding v
            && !v.isField();
  }

  private SourceSignature() {}
}
