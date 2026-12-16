// The launch screen's motion: the app's mascot rising into place over a water line,
// followed by the wordmark, drawn straight onto the canvas each frame.

import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../../launch/custom_launch.dart';
import '../../launch/whale_motion.dart';
import '../../state/app_info.dart';
import '../theme/theme.dart';

typedef _W = WhaleMotion;

/// What the launch screen keeps between frames: its colours, the system's icon, the mascot
/// image, and the wordmark's letters laid out once. [dispose] when the launch screen goes.
class WhaleScene {
  WhaleScene({required this.dark, this.icon, TextStyle? text, this.mascot})
    : colours = dark ? WhaleColours.dark : WhaleColours.light,
      _style = (text ?? const TextStyle()).merge(
        AppType.wordmark(size: _W.wordmarkSize, color: dark ? LaunchColors.paper : LaunchColors.ink),
      );

  final bool dark;

  /// The icon as the system's launch window drew it (with its plate), or null when it drew none.
  final ui.Image? icon;

  /// The mascot image shown during the launch motion (assets/brand/mascot.png).
  ui.Image? mascot;

  final WhaleColours colours;
  final TextStyle _style;

  /// One [TextPainter] per character of [AppInfo.name].
  late final List<TextPainter> letters = [
    for (final ch in AppInfo.name.split('')) _letter(ch, _style)..layout(),
  ];

  static TextPainter _letter(String ch, TextStyle style) => TextPainter(
    text: TextSpan(text: ch, style: style),
    textDirection: TextDirection.ltr,
    textScaler: TextScaler.noScaling,
  );

  void dispose() {
    for (final letter in letters) {
      letter.dispose();
    }
  }
}

/// The launch at [progress] (0 → 1 over [WhaleMotion.total]), the stage centred on [cover]:
/// the system's icon square on the screen.
class WhalePainter extends CustomPainter {
  WhalePainter({required this.scene, required this.cover, required this.progress}) : super(repaint: progress);

  final WhaleScene scene;
  final Rect cover;
  final Animation<double> progress;

  @override
  void paint(Canvas canvas, Size size) {
    final p = progress.value.clamp(0.0, 1.0);
    final centre = cover.center;
    final iconSide = cover.width;
    final ink = scene.dark ? LaunchColors.paper : LaunchColors.ink;

    // The mascot rises from below, settles with a small bounce, then lifts a little at the end.
    final appear = Curves.easeOutCubic.transform(((p - 0.02) / 0.28).clamp(0.0, 1.0));
    final bounce = p > 0.30 && p < 0.45 ? math.sin((p - 0.30) / 0.15 * math.pi) * 0.03 : 0.0;
    final settle = Curves.easeInOutCubic.transform(((p - 0.82) / 0.18).clamp(0.0, 1.0));
    final side = iconSide * (0.72 + 0.28 * appear) * (1 + bounce) * (1 - 0.08 * settle);
    final dy = (1 - appear) * iconSide * 0.35 - settle * iconSide * 0.10;
    final image = scene.mascot;
    if (image != null && appear > 0) {
      final dst = Rect.fromCenter(center: Offset(centre.dx, centre.dy + dy), width: side, height: side);
      canvas.saveLayer(
        Offset.zero & size,
        Paint()..color = Color.fromRGBO(0, 0, 0, appear),
      );
      canvas.drawImageRect(
        image,
        Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble()),
        dst,
        Paint()..filterQuality = FilterQuality.medium,
      );
      canvas.restore();
    }

    // The water line opens under the mascot and fades as the wordmark arrives.
    final lineT = Curves.easeOutCubic.transform(((p - 0.34) / 0.16).clamp(0.0, 1.0));
    final lineOut = Curves.easeInCubic.transform(((p - 0.72) / 0.10).clamp(0.0, 1.0));
    final lineHalf = iconSide * 0.42 * lineT * (1 - lineOut);
    final lineY = centre.dy + iconSide * 0.52 + 18 + dy * 0.3;
    if (lineHalf > 0.5) {
      canvas.drawLine(
        Offset(centre.dx - lineHalf, lineY),
        Offset(centre.dx + lineHalf, lineY),
        Paint()
          ..color = ink.withValues(alpha: 0.5 * (1 - lineOut))
          ..strokeWidth = 1.5
          ..strokeCap = StrokeCap.round,
      );
    }

    // The wordmark rises out of the water one character at a time.
    final letters = scene.letters;
    if (letters.isNotEmpty) {
      final gap = 2.0;
      final total = letters.fold<double>(0, (w, t) => w + t.width) + gap * (letters.length - 1);
      var x = centre.dx - total / 2;
      final wordY = lineY + 18;
      for (var i = 0; i < letters.length; i++) {
        final start = 0.42 + i * 0.06;
        final a = Curves.easeOut.transform(((p - start) / 0.12).clamp(0.0, 1.0));
        if (a > 0) {
          final rise = (1 - a) * 10 - settle * 6;
          canvas.saveLayer(
            Rect.fromLTWH(x - 4, wordY - 44, letters[i].width + 8, 60),
            Paint()..color = Color.fromRGBO(0, 0, 0, a),
          );
          letters[i].paint(canvas, Offset(x, wordY + rise));
          canvas.restore();
        }
        x += letters[i].width + gap;
      }
    }
  }

  @override
  bool shouldRepaint(WhalePainter old) => old.scene != scene || old.cover != cover || old.progress != progress;
}

/// The whale launch's colours, for the system's light or dark launch window.
class WhaleColours {
  const WhaleColours({
    required this.back,
    required this.belly,
    required this.under,
    required this.groove,
    required this.mouth,
    required this.eye,
    required this.rim,
    required this.knob,
    required this.markBack,
    required this.markBelly,
    required this.finJoint,
    required this.water,
    required this.waterLine,
    required this.waterFill,
    required this.drop,
    required this.mist,
    required this.sweep,
    required this.sheen,
    required this.sheenMix,
    required this.glow,
    required this.glowInner,
    required this.glowPeak,
    this.eyeAlpha = 1,
  });

  /// The whale: its back (top → flank), belly, the undersides of fluke and flipper, its markings.
  final List<Color> back;
  final List<Color> belly;
  final List<Color> under;
  final Color groove;
  final Color mouth;
  final Color eye;
  final Color rim;
  final Color knob;
  final double eyeAlpha;

  /// The mark's own tail and belly colours (brand_glyph.g.dart), which the whale's go halfway to
  /// as its outline becomes the mark's; the small fin's, where it joins the tail.
  final List<Color> markBack;
  final List<Color> markBelly;
  final Color finJoint;

  final Color water;
  final double waterLine;
  final double waterFill;
  final Color drop;
  final Color mist;
  final double sweep;

  /// The wordmark's ink under the light: [sheenMix] of the way to [sheen].
  final Color sheen;
  final double sheenMix;

  /// The light along the mark's edge (outer, inner) and inside it at its brightest.
  final Color glow;
  final Color glowInner;
  final double glowPeak;

  /// [flat] of the way to the mark's colours, the markings at [keep] (by default, as much as the
  /// colours are left).
  WhaleColours toward(double flat, [double? keep]) {
    final k = keep ?? 1 - flat;
    if (flat <= 0 && k >= 1) return this;
    Color mix(Color a, Color b) => Color.lerp(a, b, flat)!;
    Color fade(Color c) => c.withValues(alpha: c.a * k);
    return WhaleColours(
      back: [mix(back[0], markBack[0]), mix(back[1], markBack[1]), mix(back[2], markBack[1])],
      belly: [mix(belly[0], markBelly[0]), mix(belly[1], markBelly[1])],
      under: [mix(under[0], markBack[1]), mix(under[1], markBack[1])],
      groove: fade(groove),
      mouth: fade(mouth),
      rim: fade(rim),
      knob: fade(knob),
      eye: eye,
      eyeAlpha: k,
      markBack: markBack,
      markBelly: markBelly,
      finJoint: finJoint,
      water: water,
      waterLine: waterLine,
      waterFill: waterFill,
      drop: drop,
      mist: mist,
      sweep: sweep,
      sheen: sheen,
      sheenMix: sheenMix,
      glow: glow,
      glowInner: glowInner,
      glowPeak: glowPeak,
    );
  }

  static const light = WhaleColours(
    back: [Color(0xFF2F4BB5), Color(0xFF4A72D4), Color(0xFF6A97E5)],
    belly: [Color(0xFFE4E9FB), Color(0xFFC3CEF4)],
    under: [Color(0xFFC9D4F6), Color(0xFFEEF1FD)],
    groove: Color.fromRGBO(118, 136, 212, 0.55),
    mouth: Color.fromRGBO(34, 46, 112, 0.5),
    eye: Color(0xFF141C52),
    rim: Color.fromRGBO(255, 255, 255, 0.48),
    knob: Color.fromRGBO(255, 255, 255, 0.55),
    markBack: [Color(0xFF4261CD), Color(0xFF5E93E1)],
    markBelly: [Color(0xFF7B8DE0), Color(0xFF7075D2)],
    finJoint: Color(0xFF4E68CE),
    water: Color.fromRGBO(123, 141, 224, 1),
    waterLine: 0.58,
    waterFill: 0.22,
    drop: Color(0xFF6B8EE0),
    mist: Color.fromRGBO(155, 180, 242, 1),
    sweep: 0.38,
    sheen: Color(0xFF6C84D8),
    sheenMix: 0.42,
    glow: Color.fromRGBO(112, 145, 232, 1),
    glowInner: Color(0xFFFFFFFF),
    glowPeak: 0.42,
  );

  static const dark = WhaleColours(
    back: [Color(0xFF7895EE), Color(0xFFA0BBF7), Color(0xFFCFE0FC)],
    belly: [Color(0xFFF5F6FF), Color(0xFFDCE3FB)],
    under: [Color(0xFFE6ECFD), Color(0xFFFFFFFF)],
    groove: Color.fromRGBO(140, 160, 230, 0.58),
    mouth: Color.fromRGBO(30, 42, 100, 0.52),
    eye: Color(0xFF1B2560),
    rim: Color.fromRGBO(255, 255, 255, 0.58),
    knob: Color.fromRGBO(255, 255, 255, 0.62),
    markBack: [Color(0xFF8FAFFA), Color(0xFFDDEEFD)],
    markBelly: [Color(0xFFCCD8FB), Color(0xFFECEAFE)],
    finJoint: Color(0xFF8EADFB),
    water: Color.fromRGBO(166, 195, 250, 1),
    waterLine: 0.54,
    waterFill: 0.16,
    drop: Color(0xFFB9CEFA),
    mist: Color.fromRGBO(205, 220, 255, 1),
    sweep: 0.48,
    sheen: Color(0xFFFFFFFF),
    sheenMix: 0.65,
    glow: Color.fromRGBO(175, 204, 255, 1),
    glowInner: Color.fromRGBO(235, 244, 255, 1),
    glowPeak: 0.30,
  );
}
