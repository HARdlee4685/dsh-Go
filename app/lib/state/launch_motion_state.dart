import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

const launchMotionPrefsKey = 'launch_motion_enabled';

/// Whether the default launch screen plays its animation (false: static icon).
final launchMotionEnabledProvider = AsyncNotifierProvider<LaunchMotionController, bool>(
  LaunchMotionController.new,
);

class LaunchMotionController extends AsyncNotifier<bool> {
  @override
  Future<bool> build() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(launchMotionPrefsKey) ?? true;
  }

  Future<void> set(bool enabled) async {
    state = AsyncData(enabled);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(launchMotionPrefsKey, enabled);
  }
}
