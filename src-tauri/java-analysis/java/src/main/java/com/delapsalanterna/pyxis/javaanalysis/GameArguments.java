package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.eclipse.jdt.core.dom.*;

/** Only literal arguments of a resolved game API overload carry a game identity. */
final class GameArguments {
  private GameArguments() {}

  static JsonObject read(StringLiteral literal) {
    ASTNode argument = literal;
    while (argument.getParent() instanceof ParenthesizedExpression) argument = argument.getParent();
    if (!(argument.getParent() instanceof MethodInvocation call)
        || call.arguments().size() != 1
        || call.arguments().get(0) != argument
        || (literal.getFlags() & (ASTNode.MALFORMED | ASTNode.RECOVERED)) != 0) return null;
    String method = call.getName().getIdentifier();
    String target =
        switch (method) {
          case "getWeaponSpec" -> "weapon";
          case "getProjectileSpec", "getMissileSpec" -> "projectile";
          case "getHullSpec" -> "ship";
          case "getVariant", "doesVariantExist" -> "variant";
          case "getSkillSpec" -> "skill";
          case "getAbilitySpec" -> "abilities";
          case "getMarketConditionSpec" -> "marketConditions";
          case "getHullModSpec" -> "hullmods";
          case "getFighterWingSpec" -> "wings";
          case "getCommoditySpec" -> "commodities";
          case "getFactionSpec", "getFaction" -> "faction";
          case "getIndustrySpec" -> "industries";
          case "getSpecialItemSpec" -> "specialItems";
          case "getShipSystemSpec" -> "system";
          case "getSprite", "loadTexture", "loadTextureConvertBlackToAlpha", "unloadTexture" ->
              "texture";
          default -> null;
        };
    if (target == null) return null;
    var binding = call.resolveMethodBinding();
    if (binding == null || binding.isRecovered()) return null;
    var declaration = binding.getMethodDeclaration();
    var owner = declaration.getDeclaringClass();
    var parameters = declaration.getParameterTypes();
    String required =
        method.equals("getFaction")
            ? "com.fs.starfarer.api.campaign.SectorAPI"
            : "com.fs.starfarer.api.SettingsAPI";
    if (owner == null
        || owner.isRecovered()
        || !required.equals(owner.getQualifiedName())
        || parameters.length != 1
        || !"java.lang.String".equals(parameters[0].getQualifiedName())) return null;
    // The replacement span excludes the physical delimiters, even when the ID contains escapes.
    String raw = literal.getEscapedValue();
    if (raw.length() < 2
        || raw.charAt(0) != '"'
        || raw.charAt(raw.length() - 1) != '"'
        || !(literal.resolveConstantExpressionValue() instanceof String value)) return null;
    int start = literal.getStartPosition();
    return AstFacts.object(
        "target",
        target,
        "method",
        method,
        "value",
        value,
        "range",
        AstFacts.object("start", start + 1, "end", start + literal.getLength() - 1));
  }

  static void add(JsonArray results, StringLiteral literal) {
    var item = read(literal);
    if (item != null) results.add(item);
  }

  static JsonArray collect(CompilationUnit unit) {
    var results = new JsonArray();
    unit.accept(
        new ASTVisitor() {
          @Override
          public boolean visit(StringLiteral node) {
            add(results, node);
            return false;
          }
        });
    return results;
  }
}
