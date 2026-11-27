method Abs(x: int) returns (y: int)
  ensures y >= 0
{
  if x < 0 { y := -x; } else { y := x; }
}

method Twice(x: int) returns (y: int)
  ensures y == 2 * x
{
  y := x + x;
}
