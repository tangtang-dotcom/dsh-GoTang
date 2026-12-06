import 'package:flutter/widgets.dart';

/// 键盘收起时不要每一帧都缩一遍页面。
///
/// Android 在键盘动画的每一帧都上报新的 `viewInsets`。整页 Scaffold 跟着
/// 每帧 resize，聊天列表里的 `LayoutBuilder` 也就每帧重建一次整棵滚动树，
/// 收起键盘时看起来就是整屏一顿。
///
/// 这里只改「收起」：键盘高度降到峰值八成以下，就直接回到 0，让页面一次
/// 展开，剩下的下滑动画由系统键盘自己画。展开时仍逐帧跟随，输入条不会
/// 和键盘脱节。
class SteadyKeyboardInset extends StatefulWidget {
  const SteadyKeyboardInset({super.key, required this.child});

  final Widget child;

  @override
  State<SteadyKeyboardInset> createState() => _SteadyKeyboardInsetState();
}

class _SteadyKeyboardInsetState extends State<SteadyKeyboardInset> {
  double _inset = 0;
  double _peak = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final target = MediaQuery.viewInsetsOf(context).bottom;
    if (target == _inset) return;
    if (target > _inset) {
      _peak = target;
      _inset = target;
      return;
    }
    // 收起：过了峰值的八成，剩下的一起收掉。
    if (_peak > 0 && target < _peak * 0.8) {
      _peak = 0;
      _inset = 0;
      return;
    }
    _inset = target;
  }

  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    return MediaQuery(
      data: media.copyWith(viewInsets: media.viewInsets.copyWith(bottom: _inset)),
      child: widget.child,
    );
  }
}
